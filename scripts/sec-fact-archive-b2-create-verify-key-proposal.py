"""Create one bucket-verification application key. Proposal only.

Running this file sends two HTTPS requests: b2_authorize_account, then
b2_create_key. The master secret is read with getpass. It is never printed
or written to disk. Python strings cannot be wiped, so clearing a bytearray
only overwrites that one buffer. Copies held by the caller or by urllib
remain until garbage collection.
"""

import base64
import getpass
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

KEY_NAME = "AssetScore-Bucket-Verify"
BUCKET_ID = "cf197e4966354449ac280b14"
CAPABILITIES = ["listBuckets", "readBucketRetentions"]
CONFIRMATION = "CREATE ASSETSCORE VERIFICATION KEY"
AUTHORIZE_URL = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
CREATE_PATH = "/b2api/v4/b2_create_key"
TIMEOUT_SECONDS = 30
API_HOST = re.compile(r"^api[0-9]{3}\.backblazeb2\.com$")
CREATE_FIELDS = ("accountId", "keyName", "capabilities", "bucketIds")


class CreationError(Exception):
    pass


class AmbiguousOutcome(CreationError):
    pass


class RedirectRejected(CreationError):
    def __init__(self, code):
        self.code = code
        super().__init__(f"HTTP {code} redirect rejected")


class RejectRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Replace urllib's redirect handler. No second request is created."""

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
    """Overwrite one bytearray.

    This does not erase str objects, bytes objects, or copies retained by
    urllib. Those copies cannot be reliably wiped in CPython.
    """
    if isinstance(buf, bytearray):
        for index in range(len(buf)):
            buf[index] = 0


def basic_authorization(key_id, secret_buf):
    """Return one header buffer. base64.b64encode also creates a temporary bytes copy."""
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


def parse_json(raw):
    """Return malformed, value. Parser errors are discarded because they can contain the document."""
    if not isinstance(raw, (bytes, bytearray)):
        return True, None
    try:
        text = raw.decode("utf-8")
    except UnicodeError:
        return True, None
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        value = None
        malformed = True
    else:
        malformed = False
    text = None
    return malformed, value


def parse_authorize(raw):
    malformed, payload = parse_json(raw)
    if malformed:
        raise CreationError("authorization response was not valid JSON")
    if not isinstance(payload, dict):
        raise CreationError("authorization response did not have the required structure")
    api = payload.get("apiInfo")
    storage = api.get("storageApi") if isinstance(api, dict) else None
    account_id = payload.get("accountId")
    api_url = storage.get("apiUrl") if isinstance(storage, dict) else None
    token = payload.get("authorizationToken")
    missing = []
    if not isinstance(account_id, str) or account_id == "":
        missing.append("accountId")
    if not isinstance(api_url, str) or api_url == "":
        missing.append("apiUrl")
    if not isinstance(token, str) or token == "":
        missing.append("authorizationToken")
    if missing:
        raise CreationError("authorization response did not include " + ", ".join(missing))
    return account_id, api_url, token


def validate_api_url(api_url):
    parts = urllib.parse.urlsplit(api_url)
    if parts.scheme != "https":
        raise CreationError("authorization API URL is not HTTPS")
    if parts.username is not None or parts.password is not None:
        raise CreationError("authorization API URL is not a bare Backblaze API URL")
    if "?" in api_url or "#" in api_url or parts.query or parts.fragment:
        raise CreationError("authorization API URL is not a bare Backblaze API URL")
    if parts.path not in ("", "/"):
        raise CreationError("authorization API URL is not a bare Backblaze API URL")
    if parts.port not in (None, 443):
        raise CreationError("authorization API URL is not a bare Backblaze API URL")
    if not API_HOST.fullmatch(parts.hostname or ""):
        raise CreationError("authorization API URL is not a Backblaze API host")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, CREATE_PATH, "", ""))


def create_body(account_id):
    body = {
        "accountId": account_id,
        "keyName": KEY_NAME,
        "capabilities": list(CAPABILITIES),
        "bucketIds": [BUCKET_ID],
    }
    validate_create_body(body)
    return body


def validate_create_body(body):
    if not isinstance(body, dict) or tuple(body.keys()) != CREATE_FIELDS:
        raise CreationError("create body fields were not the four required fields")
    if not isinstance(body["accountId"], str) or body["accountId"] == "":
        raise CreationError("create body account id was missing")
    if body["keyName"] != KEY_NAME:
        raise CreationError("create body key name did not match")
    if body["capabilities"] != list(CAPABILITIES):
        raise CreationError("create body capabilities did not match")
    if body["bucketIds"] != [BUCKET_ID]:
        raise CreationError("create body bucket restriction did not match")
    if "namePrefix" in body or "validDurationInSeconds" in body:
        raise CreationError("create body contained a field that is not allowed")


def validate_created(payload, malformed, expected_account_id):
    if malformed:
        raise AmbiguousOutcome(
            "The create response was not valid JSON. The outcome is uncertain. "
            "No retry was attempted. Inspect the application keys in Backblaze before trying again."
        )
    if not isinstance(payload, dict):
        raise AmbiguousOutcome(
            "The create response did not have the required structure. The outcome is uncertain. "
            "No retry was attempted. Inspect the application keys in Backblaze before trying again."
        )
    problems = []
    if payload.get("keyName") != KEY_NAME:
        problems.append("key name did not match")
    capabilities = payload.get("capabilities")
    if (
        not isinstance(capabilities, list)
        or sorted(capabilities) != sorted(CAPABILITIES)
        or len(capabilities) != len(CAPABILITIES)
    ):
        problems.append("capabilities did not match")
    if payload.get("bucketIds") != [BUCKET_ID]:
        problems.append("bucket restriction did not match")
    returned_account_id = payload.get("accountId")
    if (
        not isinstance(expected_account_id, str)
        or expected_account_id == ""
        or not isinstance(returned_account_id, str)
        or returned_account_id == ""
        or returned_account_id != expected_account_id
    ):
        problems.append("account id did not match")
    if "namePrefix" in payload and payload.get("namePrefix") is not None:
        problems.append("name prefix was present")
    if "expirationTimestamp" in payload and payload.get("expirationTimestamp") is not None:
        problems.append("expiration was present")
    key_id = payload.get("applicationKeyId")
    secret = payload.get("applicationKey")
    if not isinstance(key_id, str) or key_id == "":
        problems.append("key id was missing")
        key_id = None
    if not isinstance(secret, str) or secret == "":
        problems.append("application key was missing")
        secret = None
    if problems:
        return None, None, "; ".join(problems)
    return key_id, secret, None


class Transport:
    """HTTPS client for the two approved calls. It accepts no alternate opener or handler."""

    def __init__(self):
        # ProxyHandler({}) does not read proxy environment variables.
        # HTTPSHandler() keeps the default certificate check.
        self.opener = urllib.request.build_opener(
            RejectRedirectHandler(),
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(),
        )
        self.timeout = TIMEOUT_SECONDS

    def request(self, operation, url, headers, body):
        if operation == "b2_authorize_account":
            if url != AUTHORIZE_URL or body is not None:
                raise CreationError("unexpected authorize request")
            method = "GET"
        elif operation == "b2_create_key":
            self._require_create_url(url)
            if not isinstance(body, bytes):
                raise CreationError("unexpected create request")
            method = "POST"
        else:
            raise CreationError("operation is not allowed")
        call = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with self.opener.open(call, timeout=self.timeout) as response:
                status = int(response.status)
                if 300 <= status < 400:
                    raise RedirectRejected(status)
                return status, response.read()
        except RedirectRejected:
            raise
        except TimeoutError:
            self._timeout(operation)
        except urllib.error.HTTPError as exc:
            code = int(exc.code)
            if 300 <= code < 400:
                raise RedirectRejected(code) from None
            return code, b""
        except OSError:
            self._network(operation)

    @staticmethod
    def _require_create_url(url):
        parts = urllib.parse.urlsplit(url)
        if (
            parts.scheme != "https"
            or not API_HOST.fullmatch(parts.hostname or "")
            or parts.path != CREATE_PATH
            or "?" in url
            or "#" in url
            or parts.query
            or parts.fragment
            or parts.port not in (None, 443)
            or parts.username is not None
            or parts.password is not None
        ):
            raise CreationError("unexpected create endpoint")

    @staticmethod
    def _timeout(operation):
        if operation == "b2_create_key":
            raise AmbiguousOutcome(
                "The create request timed out. The outcome is uncertain. "
                "No retry was attempted. Inspect the application keys in Backblaze before trying again."
            )
        raise CreationError("authorization timed out; no application key was created")

    @staticmethod
    def _network(operation):
        if operation == "b2_create_key":
            raise AmbiguousOutcome(
                "The create request ended with a network error. The outcome is uncertain. "
                "No retry was attempted. Inspect the application keys in Backblaze before trying again."
            )
        raise CreationError("authorization network error; no application key was created")


def perform(master_key_id, master_secret, read_confirmation, write):
    """Create the key. master_secret is a str and cannot be wiped; this function drops its reference."""
    secret_buf = bytearray()
    header_buf = bytearray()
    token_buf = bytearray()
    header_value = None
    token_value = None
    authorize_headers = None
    create_headers = None
    try:
        if not isinstance(master_key_id, str) or master_key_id.strip() == "":
            write("master application key ID was empty")
            return 1
        if not isinstance(master_secret, str) or master_secret == "":
            write("master application key secret was empty")
            return 1
        secret_buf = bytearray(master_secret.encode("utf-8"))
        master_secret = None
        header_buf = basic_authorization(master_key_id, secret_buf)
        clear_buffer(secret_buf)
        header_value = header_buf.decode("ascii")
        clear_buffer(header_buf)
        transport = Transport()
        authorize_headers = {"Authorization": header_value}
        status, raw = transport.request(
            "b2_authorize_account",
            AUTHORIZE_URL,
            authorize_headers,
            None,
        )
        authorize_headers.clear()
        header_value = None
        if status != 200:
            write(f"authorization failed with HTTP {status}")
            return 1
        account_id, api_url, token = parse_authorize(raw)
        raw = None
        token_buf = bytearray(token.encode("utf-8"))
        token = None
        create_url = validate_api_url(api_url)
        body = create_body(account_id)
        write(
            "The next request creates a new application key and requires the master key's writeKeys authority."
        )
        phrase = read_confirmation()
        if phrase != CONFIRMATION:
            write("confirmation did not match; no application key was created")
            return 1
        token_value = token_buf.decode("utf-8")
        clear_buffer(token_buf)
        create_headers = {
            "Authorization": token_value,
            "Content-Type": "application/json",
        }
        status, raw = transport.request(
            "b2_create_key",
            create_url,
            create_headers,
            json.dumps(body, separators=(",", ":")).encode("utf-8"),
        )
        create_headers.clear()
        token_value = None
        if status != 200:
            raw = None
            write(f"create failed with HTTP {status}")
            return 1
        malformed, payload = parse_json(raw)
        raw = None
        key_id, application_key, problem = validate_created(payload, malformed, account_id)
        payload = None
        if problem:
            application_key = None
            key_id = None
            write(
                "The create response did not match the required key. "
                + problem
                + ". The returned secret was not printed. "
                + "A key may already exist. Inspect Backblaze before another creation."
            )
            return 1
        write("A new restricted application key was created.")
        write("Backblaze returns the secret only once. It cannot be retrieved again.")
        write("applicationKeyId: " + key_id)
        write("applicationKey: " + application_key)
        write("This script did not write the key to disk.")
        application_key = None
        key_id = None
        return 0
    except AmbiguousOutcome as exc:
        write(str(exc))
        return 2
    except (RedirectRejected, CreationError) as exc:
        write(str(exc))
        return 1
    finally:
        clear_buffer(secret_buf)
        clear_buffer(header_buf)
        clear_buffer(token_buf)
        if isinstance(authorize_headers, dict):
            authorize_headers.clear()
        if isinstance(create_headers, dict):
            create_headers.clear()
        header_value = None
        token_value = None
        master_secret = None


def main(argv=None, read_key_id=None, read_secret=None, read_confirmation=None, write=None):
    argv = list(sys.argv if argv is None else argv)
    write = write or (lambda line: print(line))
    if len(argv) != 1:
        write("This script does not accept command-line arguments.")
        return 1
    read_key_id = read_key_id or (lambda: input("Master application key ID: "))
    read_secret = read_secret or (lambda: getpass.getpass("Master application key secret: "))
    read_confirmation = read_confirmation or (
        lambda: input("Type CREATE ASSETSCORE VERIFICATION KEY to continue: ")
    )
    # getpass returns a str. Assigning None drops this reference only.
    secret = None
    try:
        secret = read_secret()
        return perform(read_key_id(), secret, read_confirmation, write)
    except Exception:
        write("The request stopped because of an unexpected failure.")
        return 1
    finally:
        secret = None


if __name__ == "__main__":
    sys.exit(main())
