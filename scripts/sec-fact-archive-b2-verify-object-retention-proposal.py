"""Verify per-object retention for one bucket. Proposal only.

Running this file sends b2_authorize_account and then one or more
b2_list_file_versions calls. The restricted key is read with getpass. It is
never printed or written to disk. Clearing a bytearray does not wipe Python
strings or copies retained by urllib.

The current b2_list_file_versions documentation describes a GET and also
states that a POST with a JSON body remains accepted. This proposal uses that
POST form. It does not download file bytes and does not read bucket-level
default retention. A positive retainUntilTimestamp is not a five-year claim.

b2_list_file_versions does not provide an atomic snapshot. Concurrent bucket
changes during pagination can affect completeness. A finished report is not a
point-in-time snapshot. This proposal does not call a locking or snapshot API.

JSON objects are rejected when the same key appears twice at any nesting
level. At most MAX_RESPONSE_BYTES of a response body are retained. After that
exact count, one extra byte is read. If that byte is present, the body is
rejected and is not parsed. The intended application key sets namePrefix to
JSON null. An empty string, whitespace, or another value is not treated as
that setting.
"""

import base64
import getpass
import json
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

KEY_NAME = "AssetScore-Object-Retention-Verify"
BUCKET_NAME = "AssetScore"
BUCKET_ID = "cf197e4966354449ac280b14"
CAPABILITIES = ["listFiles", "readFileRetentions"]
AUTHORIZE_URL = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
LIST_PATH = "/b2api/v4/b2_list_file_versions"
TIMEOUT_SECONDS = 30
MAX_FILE_COUNT = 1000
MAX_LIST_PAGES = 1000
# A list page holds at most MAX_FILE_COUNT versions. 16 KiB of JSON per
# version covers a long file name, file id, file info, and retention object.
# 1000 * 16 KiB = 16,384,000 bytes. Authorize and list bodies share this cap.
# At most MAX_RESPONSE_BYTES bytes are retained. One extra byte may be read
# after that count to distinguish an exact-limit body from a larger one.
MAX_VERSION_JSON_BYTES = 16 * 1024
MAX_RESPONSE_BYTES = MAX_FILE_COUNT * MAX_VERSION_JSON_BYTES
READ_CHUNK_BYTES = 64 * 1024
API_HOST = re.compile(r"^api[0-9]{3}\.backblazeb2\.com$")
POSITIVE_INTEGER = re.compile(r"[1-9][0-9]*")
SCAN_LIMITATION = (
    "LIMITATION — b2_list_file_versions does not provide an atomic snapshot. "
    "Concurrent bucket changes during pagination can affect completeness. "
    "This result is not a point-in-time snapshot."
)


class VerificationError(Exception):
    pass


class DuplicateJsonKey(Exception):
    """A JSON object repeated a key. The key and value are not stored."""


class RedirectRejected(VerificationError):
    def __init__(self, code):
        self.code = code
        super().__init__(f"HTTP {code} redirect rejected")


class RejectRedirectHandler(urllib.request.HTTPRedirectHandler):
    def http_error_301(self, req, fp, code, msg, headers):
        self._reject(fp, code)

    http_error_302 = http_error_303 = http_error_307 = http_error_308 = http_error_301

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._reject(fp, code)

    @staticmethod
    def _reject(fp, code):
        try:
            if fp is not None:
                fp.close()
        except Exception:
            pass
        raise RedirectRejected(code)


def clear_buffer(buf):
    """Overwrite one bytearray. This does not erase str objects."""
    if isinstance(buf, bytearray):
        for index in range(len(buf)):
            buf[index] = 0


def basic_authorization(key_id, secret_buf):
    raw = bytearray(key_id.encode("utf-8"))
    try:
        raw += b":"
        raw += bytes(secret_buf)
        encoded = bytearray(base64.b64encode(raw))
    finally:
        clear_buffer(raw)
    header = bytearray(b"Basic ")
    header += encoded
    clear_buffer(encoded)
    return header


def reject_duplicate_pairs(pairs):
    """object_pairs_hook. Reject a repeated key at this object and every nested object."""
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise DuplicateJsonKey()
        obj[key] = value
    return obj


def parse_json(raw):
    """Return (status, value). status is None, 'malformed', or 'duplicate'.

    Duplicate keys are rejected at every object nesting level. The decoded
    value is returned only for a complete document with no duplicate keys.
    """
    if not isinstance(raw, (bytes, bytearray)):
        return "malformed", None
    try:
        text = raw.decode("utf-8")
    except UnicodeError:
        return "malformed", None
    try:
        value = json.loads(text, object_pairs_hook=reject_duplicate_pairs)
    except DuplicateJsonKey:
        value = None
        status = "duplicate"
    except json.JSONDecodeError:
        value = None
        status = "malformed"
    else:
        status = None
    text = None
    return status, value


def json_error(status, duplicate_message, malformed_message):
    if status == "duplicate":
        raise VerificationError(duplicate_message)
    if status == "malformed":
        raise VerificationError(malformed_message)


def validate_api_url(api_url):
    parts = urllib.parse.urlsplit(api_url)
    if parts.scheme != "https":
        raise VerificationError("authorization API URL is not HTTPS")
    if parts.username is not None or parts.password is not None:
        raise VerificationError("authorization API URL is not a bare Backblaze API URL")
    if "?" in api_url or "#" in api_url or parts.query or parts.fragment:
        raise VerificationError("authorization API URL is not a bare Backblaze API URL")
    if parts.path not in ("", "/"):
        raise VerificationError("authorization API URL is not a bare Backblaze API URL")
    if parts.port not in (None, 443):
        raise VerificationError("authorization API URL is not a bare Backblaze API URL")
    if not API_HOST.fullmatch(parts.hostname or ""):
        raise VerificationError("authorization API URL is not a Backblaze API host")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, LIST_PATH, "", ""))


def validate_application_key(allowed):
    """Validate v4 apiInfo.storageApi.allowed. Do not infer scope from the key name.

    Documented fields are buckets, capabilities, and namePrefix. A bucket entry
    is {id, name}. The intended key configuration sets namePrefix to JSON null.
    This check requires that exact null. It does not treat an empty string,
    whitespace, or another empty-prefix representation as equivalent.
    """
    if not isinstance(allowed, dict):
        raise VerificationError("authorization response did not include allowed")
    found = set(allowed)
    required = {"buckets", "capabilities", "namePrefix"}
    if required - found:
        raise VerificationError("application key fields were missing")
    if found - required:
        raise VerificationError("application key fields were unexpected")
    capabilities = allowed.get("capabilities")
    buckets = allowed.get("buckets")
    prefix = allowed.get("namePrefix")
    if not isinstance(capabilities, list) or not all(isinstance(item, str) for item in capabilities):
        raise VerificationError("application key field types were invalid")
    if len(capabilities) != len(set(capabilities)) or sorted(capabilities) != sorted(CAPABILITIES):
        raise VerificationError("authorization capabilities did not match")
    if not isinstance(buckets, list) or len(buckets) != 1 or not isinstance(buckets[0], dict):
        raise VerificationError("authorization bucket scope did not match")
    entry = buckets[0]
    if set(entry) != {"id", "name"}:
        raise VerificationError("authorization bucket scope did not match")
    if not isinstance(entry.get("id"), str) or not isinstance(entry.get("name"), str):
        raise VerificationError("application key field types were invalid")
    if entry.get("id") != BUCKET_ID or entry.get("name") != BUCKET_NAME:
        raise VerificationError("authorization bucket scope did not match")
    # JSON null is the intended configuration. "" and " " are different values.
    if prefix is None:
        return
    if not isinstance(prefix, str):
        raise VerificationError("application key field types were invalid")
    raise VerificationError("authorization name prefix was not unrestricted")


def validate_authorization(payload):
    if not isinstance(payload, dict):
        raise VerificationError("authorization response did not have the required structure")
    account_id = payload.get("accountId")
    token = payload.get("authorizationToken")
    api = payload.get("apiInfo")
    storage = api.get("storageApi") if isinstance(api, dict) else None
    api_url = storage.get("apiUrl") if isinstance(storage, dict) else None
    allowed = storage.get("allowed") if isinstance(storage, dict) else None
    if not isinstance(account_id, str) or account_id == "":
        raise VerificationError("authorization response did not include accountId")
    if not isinstance(api_url, str) or api_url == "":
        raise VerificationError("authorization response did not include apiUrl")
    if not isinstance(token, str) or token == "":
        raise VerificationError("authorization response did not include authorizationToken")
    validate_application_key(allowed)
    if "keyName" in payload and payload.get("keyName") != KEY_NAME:
        raise VerificationError("key name did not match")
    return account_id, validate_api_url(api_url), token, payload.get("keyName") == KEY_NAME


def require_threshold(value):
    """Accept None or a positive integer. Booleans are not integers here."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise VerificationError("minimum retainUntilTimestamp was not a positive integer")
    return value


def parse_threshold_text(text):
    if text is None:
        return None
    if not isinstance(text, str):
        raise VerificationError("minimum retainUntilTimestamp was not a positive integer")
    stripped = text.strip()
    if stripped == "":
        return None
    if POSITIVE_INTEGER.fullmatch(stripped) is None:
        raise VerificationError("minimum retainUntilTimestamp was not a positive integer")
    return require_threshold(int(stripped))


def finalize_list_body(fields, continued):
    """Return a list body whose keys are exactly the allow-list.

    The first page allows bucketId and maxFileCount. A continuation also
    allows startFileName and startFileId. prefix, delimiter, and any other
    field are rejected.
    """
    allowed = ["bucketId", "maxFileCount"]
    if continued:
        allowed.extend(["startFileName", "startFileId"])
    if set(fields) != set(allowed):
        raise VerificationError("list request contained a field that is not allowed")
    if fields.get("bucketId") != BUCKET_ID or fields.get("maxFileCount") != MAX_FILE_COUNT:
        raise VerificationError("list request contained a field that is not allowed")
    if continued:
        name = fields.get("startFileName")
        file_id = fields.get("startFileId")
        if not isinstance(name, str) or name == "" or not isinstance(file_id, str) or file_id == "":
            raise VerificationError("pagination continuation was malformed")
    return {key: fields[key] for key in allowed}


def list_body(start):
    """Build a list request from the allow-list. No prefix and no delimiter."""
    fields = {"bucketId": BUCKET_ID, "maxFileCount": MAX_FILE_COUNT}
    continued = start is not None
    if continued:
        if not isinstance(start, tuple) or len(start) != 2:
            raise VerificationError("pagination continuation was malformed")
        fields["startFileName"] = start[0]
        fields["startFileId"] = start[1]
    return finalize_list_body(fields, continued)


def continuation(payload):
    if not isinstance(payload, dict) or {"files", "nextFileName", "nextFileId"} - set(payload):
        raise VerificationError("file version list did not have the required structure")
    files = payload.get("files")
    if not isinstance(files, list) or any(not isinstance(item, dict) for item in files):
        raise VerificationError("file version list did not have the required structure")
    next_name = payload.get("nextFileName")
    next_id = payload.get("nextFileId")
    if next_name is None and next_id is None:
        return files, None
    if not isinstance(next_name, str) or next_name == "" or not isinstance(next_id, str) or next_id == "":
        raise VerificationError("pagination continuation was malformed")
    if not files:
        raise VerificationError("pagination returned no files with a continuation token")
    return files, (next_name, next_id)


def _file_id(entry, action):
    file_id = entry.get("fileId")
    if action == "folder":
        if file_id is not None:
            raise VerificationError("folder entry file id was not null")
        return None
    if not isinstance(file_id, str) or file_id.strip() == "":
        raise VerificationError("file id was missing or malformed")
    return file_id


def _positive_timestamp(value):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise VerificationError("retainUntilTimestamp was missing or invalid")
    return value


def inspect_upload(entry, threshold):
    """Require this upload's own fileRetention. Never copy a bucket default."""
    if "fileRetention" not in entry:
        raise VerificationError("fileRetention was missing")
    retention = entry.get("fileRetention")
    if not isinstance(retention, dict):
        raise VerificationError("fileRetention was malformed")
    if set(retention) != {"isClientAuthorizedToRead", "value"}:
        raise VerificationError("fileRetention was malformed")
    if retention.get("isClientAuthorizedToRead") is not True:
        raise VerificationError("fileRetention was not readable")
    value = retention.get("value")
    if not isinstance(value, dict) or set(value) != {"mode", "retainUntilTimestamp"}:
        raise VerificationError("fileRetention value was null or malformed")
    mode = value.get("mode")
    if not isinstance(mode, str) or mode != "compliance":
        raise VerificationError("retention mode was not compliance")
    timestamp = _positive_timestamp(value.get("retainUntilTimestamp"))
    if threshold is not None and timestamp < threshold:
        raise VerificationError("retainUntilTimestamp is below the supplied minimum")
    return timestamp


def classify_entry(entry, account_id, seen_ids, threshold):
    if entry.get("accountId") != account_id:
        raise VerificationError("file account id did not match")
    if entry.get("bucketId") != BUCKET_ID:
        raise VerificationError("file bucket id did not match")
    action = entry.get("action")
    file_name = entry.get("fileName")
    if not isinstance(file_name, str) or file_name == "":
        raise VerificationError("file name was missing or malformed")
    if not isinstance(action, str) or action not in {"upload", "hide", "folder", "start"}:
        raise VerificationError("file action was not a documented list action")
    file_id = _file_id(entry, action)
    if file_id is not None:
        if file_id in seen_ids:
            raise VerificationError("duplicate file id was returned")
        seen_ids.add(file_id)
    if action == "hide":
        if "fileRetention" in entry:
            raise VerificationError("hide marker included fileRetention")
        return "hide"
    if action == "folder":
        if "fileRetention" in entry:
            raise VerificationError("folder entry included fileRetention")
        return "folder"
    if action == "start":
        raise VerificationError("unfinished large file cannot be retention-verified")
    inspect_upload(entry, threshold)
    return "upload"


class Transport:
    def __init__(self):
        self.ssl_context = ssl.create_default_context()
        self.opener = urllib.request.build_opener(
            RejectRedirectHandler(),
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=self.ssl_context),
        )
        self.timeout = TIMEOUT_SECONDS

    def request(self, operation, url, headers, body):
        if operation == "b2_authorize_account":
            if url != AUTHORIZE_URL or body is not None:
                raise VerificationError("unexpected authorize request")
            method = "GET"
        elif operation == "b2_list_file_versions":
            self._require_list_url(url)
            if not isinstance(body, bytes):
                raise VerificationError("unexpected list file versions request")
            method = "POST"
        else:
            raise VerificationError("operation is not allowed")
        call = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with self.opener.open(call, timeout=self.timeout) as response:
                status = int(response.status)
                if 300 <= status < 400:
                    raise RedirectRejected(status)
                return status, read_bounded(response, MAX_RESPONSE_BYTES)
        except RedirectRejected:
            raise
        except TimeoutError:
            raise VerificationError(operation + " timed out. No retry was attempted.") from None
        except urllib.error.HTTPError as exc:
            code = int(exc.code)
            try:
                exc.close()
            except Exception:
                pass
            if 300 <= code < 400:
                raise RedirectRejected(code) from None
            raise VerificationError("b2 request failed with HTTP " + str(code) + ". No retry was attempted.") from None
        except OSError:
            raise VerificationError(operation + " ended with a network error. No retry was attempted.") from None

    @staticmethod
    def _require_list_url(url):
        parts = urllib.parse.urlsplit(url)
        if (
            parts.scheme != "https"
            or not API_HOST.fullmatch(parts.hostname or "")
            or parts.path != LIST_PATH
            or "?" in url
            or "#" in url
            or parts.query
            or parts.fragment
            or parts.port not in (None, 443)
            or parts.username is not None
            or parts.password is not None
        ):
            raise VerificationError("unexpected list file versions endpoint")


def _declared_length(response):
    headers = getattr(response, "headers", None)
    if headers is None and hasattr(response, "info"):
        headers = response.info()
    if headers is None:
        return None
    raw = headers.get("Content-Length")
    if isinstance(raw, int) and not isinstance(raw, bool):
        return raw
    if not isinstance(raw, str):
        return None
    stripped = raw.strip()
    if not stripped.isdigit():
        return None
    return int(stripped)


def read_bounded(response, limit):
    """Read one complete body, or reject it.

    A Content-Length above the limit is rejected before the body is read.
    Each later read asks only for the remaining bytes that may be retained,
    at most READ_CHUNK_BYTES. At most `limit` bytes are kept. When exactly
    `limit` bytes have been read, one extra byte is read. If that byte is
    present, the retained bytes are discarded and nothing is returned.
    A partial body is never returned as a complete document.
    """
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise VerificationError("response exceeded the maximum body size")
    declared = _declared_length(response)
    if declared is not None and declared > limit:
        raise VerificationError(
            "response exceeded the maximum body size of " + str(limit) + " bytes"
        )
    message = "response exceeded the maximum body size of " + str(limit) + " bytes"
    chunks = []
    total = 0
    while total < limit:
        want = limit - total
        if want > READ_CHUNK_BYTES:
            want = READ_CHUNK_BYTES
        chunk = response.read(want)
        if not chunk:
            break
        if not isinstance(chunk, (bytes, bytearray)) or len(chunk) > want:
            chunks = []
            raise VerificationError(message)
        chunks.append(bytes(chunk))
        total += len(chunk)
    if total == limit:
        extra = response.read(1)
        if not isinstance(extra, (bytes, bytearray)) or len(extra) != 0:
            chunks = []
            extra = b""
            raise VerificationError(message)
    body = b"".join(chunks)
    chunks = []
    return body


def report(write, counts, threshold, key_name_returned):
    write(SCAN_LIMITATION)
    uploads = counts["upload"]
    hides = counts["hide"]
    folders = counts["folder"]
    if uploads == 0 and hides == 0 and folders == 0:
        write("NO OBJECTS FOUND — per-object retention has not been verified.")
        return 1
    write("normal file versions: " + str(uploads))
    write("hide markers: " + str(hides))
    write("folder entries: " + str(folders))
    if uploads == 0:
        write("NO NORMAL FILE VERSIONS FOUND — per-object retention has not been verified.")
        return 1
    write("retention mode: compliance")
    if threshold is None:
        write("LIMITED RESULT — every normal file version had compliance mode and a positive retainUntilTimestamp.")
        write("The caller did not supply a minimum retainUntilTimestamp.")
        write("The retention threshold was not verified.")
        code = 2
    else:
        write("minimum retainUntilTimestamp: " + str(threshold))
        write("every normal file version met the supplied threshold")
        code = 0
    if key_name_returned:
        write("key name: " + KEY_NAME)
    else:
        write("key name was not returned by authorization and was not verified")
    return code


def list_all(transport, list_url, token_value, account_id, threshold):
    requested = set()
    returned = set()
    seen_ids = set()
    counts = {"upload": 0, "hide": 0, "folder": 0}
    start = None
    pages = 0
    headers = {"Authorization": token_value, "Content-Type": "application/json"}
    try:
        while True:
            if pages >= MAX_LIST_PAGES:
                raise VerificationError("pagination did not finish within the page limit")
            if start is not None and start in requested:
                raise VerificationError("pagination continuation was repeated")
            if start is not None:
                requested.add(start)
            body = list_body(start)
            status, raw = transport.request(
                "b2_list_file_versions",
                list_url,
                headers,
                json.dumps(body, separators=(",", ":")).encode("utf-8"),
            )
            pages += 1
            if status != 200:
                raise VerificationError("file version list failed with HTTP " + str(status) + ". No retry was attempted.")
            status_json, payload = parse_json(raw)
            raw = None
            json_error(
                status_json,
                "file version list contained a duplicate JSON key",
                "file version list was not valid JSON",
            )
            files, nxt = continuation(payload)
            payload = None
            for entry in files:
                kind = classify_entry(entry, account_id, seen_ids, threshold)
                counts[kind] += 1
            if nxt is None:
                return counts
            if nxt in returned or nxt in requested:
                raise VerificationError("pagination continuation was repeated")
            returned.add(nxt)
            start = nxt
    finally:
        headers.clear()
        token_value = None


def perform(key_id, application_secret, minimum_timestamp, write):
    secret_buf = bytearray()
    header_buf = bytearray()
    token_buf = bytearray()
    header_value = None
    token_value = None
    authorize_headers = None
    try:
        threshold = require_threshold(minimum_timestamp)
        if not isinstance(key_id, str) or key_id.strip() == "":
            write("application key ID was empty")
            return 1
        if not isinstance(application_secret, str) or application_secret == "":
            write("application key secret was empty")
            return 1
        secret_buf = bytearray(application_secret.encode("utf-8"))
        application_secret = None
        header_buf = basic_authorization(key_id, secret_buf)
        clear_buffer(secret_buf)
        header_value = header_buf.decode("ascii")
        clear_buffer(header_buf)
        transport = Transport()
        authorize_headers = {"Authorization": header_value}
        status, raw = transport.request("b2_authorize_account", AUTHORIZE_URL, authorize_headers, None)
        authorize_headers.clear()
        header_value = None
        if status != 200:
            write("authorization failed with HTTP " + str(status))
            return 1
        status_json, payload = parse_json(raw)
        raw = None
        json_error(
            status_json,
            "authorization response contained a duplicate JSON key",
            "authorization response was not valid JSON",
        )
        account_id, list_url, token, key_name_returned = validate_authorization(payload)
        payload = None
        token_buf = bytearray(token.encode("utf-8"))
        token = None
        token_value = token_buf.decode("utf-8")
        clear_buffer(token_buf)
        counts = list_all(transport, list_url, token_value, account_id, threshold)
        token_value = None
        return report(write, counts, threshold, key_name_returned)
    except (RedirectRejected, VerificationError) as exc:
        write(str(exc))
        return 1
    finally:
        clear_buffer(secret_buf)
        clear_buffer(header_buf)
        clear_buffer(token_buf)
        if isinstance(authorize_headers, dict):
            authorize_headers.clear()
        header_value = None
        token_value = None
        application_secret = None


def main(argv=None, read_key_id=None, read_secret=None, read_threshold=None, write=None):
    argv = list(sys.argv if argv is None else argv)
    write = write or (lambda line: print(line))
    if len(argv) != 1:
        write("This script does not accept command-line arguments.")
        return 1
    read_key_id = read_key_id or (lambda: input("Application key ID: "))
    read_secret = read_secret or (lambda: getpass.getpass("Application key secret: "))
    read_threshold = read_threshold or (
        lambda: input("Minimum retainUntilTimestamp, or empty to skip threshold verification: ")
    )
    secret = None
    try:
        secret = read_secret()
        threshold = parse_threshold_text(read_threshold())
        return perform(read_key_id(), secret, threshold, write)
    except (RedirectRejected, VerificationError) as exc:
        write(str(exc))
        return 1
    except Exception:
        write("The request stopped because of an unexpected failure.")
        return 1
    finally:
        secret = None


if __name__ == "__main__":
    sys.exit(main())
