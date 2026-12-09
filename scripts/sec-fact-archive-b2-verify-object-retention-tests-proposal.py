"""Synthetic tests for the object-retention verifier. No network and no credentials."""

import email.message
import importlib.util
import json
import ssl
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def load():
    path = ROOT / "sec-fact-archive-b2-verify-object-retention-proposal.py"
    spec = importlib.util.spec_from_file_location("sec_fact_archive_b2_verify_object_retention", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TOOL = load()
KEY_ID = "synthetic-object-retention-key-id"
SECRET = "synthetic-object-retention-secret"
TOKEN = "synthetic-auth-token"
ACCOUNT = "synthetic-account-id"
API_URL = "https://api001.backblazeb2.com"
THRESHOLD = 1700000000000


def authorize_payload(**overrides):
    allowed = {
        "buckets": [{"id": TOOL.BUCKET_ID, "name": TOOL.BUCKET_NAME}],
        "capabilities": list(TOOL.CAPABILITIES),
        "namePrefix": None,
    }
    allowed.update(overrides.pop("allowed", {}))
    payload = {
        "accountId": ACCOUNT,
        "authorizationToken": TOKEN,
        "apiInfo": {"storageApi": {"apiUrl": API_URL, "allowed": allowed}},
        "keyName": TOOL.KEY_NAME,
    }
    payload.update(overrides)
    return payload


def version(file_id="file-1", name="part-0000.parquet", mode="compliance", timestamp=THRESHOLD, action="upload", retention="present"):
    entry = {
        "accountId": ACCOUNT,
        "action": action,
        "bucketId": TOOL.BUCKET_ID,
        "fileName": name,
        "fileId": None if action == "folder" else file_id,
    }
    if isinstance(action, str) and action in {"upload", "start"} and retention == "present":
        entry["fileRetention"] = {
            "isClientAuthorizedToRead": True,
            "value": {"mode": mode, "retainUntilTimestamp": timestamp},
        }
    elif retention == "omit":
        pass
    elif retention == "null-value":
        entry["fileRetention"] = {"isClientAuthorizedToRead": True, "value": None}
    elif retention == "malformed":
        entry["fileRetention"] = ["compliance"]
    elif retention == "unauthorized":
        entry["fileRetention"] = {"isClientAuthorizedToRead": False, "value": None}
    return entry


def page(files, next_name=None, next_id=None):
    return json.dumps({"files": files, "nextFileName": next_name, "nextFileId": next_id})


class FakeResponse:
    def __init__(self, status, body, location, url, extra_headers=None):
        self.code = status
        self.status = status
        self.msg = "OK"
        self.url = url
        self._body = body if isinstance(body, bytes) else body.encode()
        self.was_read = False
        self.was_closed = False
        self.bytes_consumed = 0
        self.headers = email.message.Message()
        if location:
            self.headers["Location"] = location
        if extra_headers:
            for key, value in extra_headers.items():
                self.headers[key] = value

    def info(self):
        return self.headers

    def read(self, amt=-1):
        self.was_read = True
        if amt is None or amt < 0:
            data = self._body
            self._body = b""
        else:
            data = self._body[:amt]
            self._body = self._body[amt:]
        self.bytes_consumed += len(data)
        return data

    def geturl(self):
        return self.url

    def close(self):
        self.was_closed = True
        return None

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class CapturedHttps:
    def __init__(self, responder):
        self.responder = responder
        self.calls = []
        self.responses = []
        self._original = None

    def __enter__(self):
        self._original = urllib.request.HTTPSHandler.https_open

        def https_open(_handler, req):
            self.calls.append(req)
            result = self.responder(req)
            if isinstance(result, Exception):
                raise result
            status, body, location = result[0], result[1], result[2]
            extra_headers = result[3] if len(result) > 3 else None
            response = FakeResponse(status, body, location, req.full_url, extra_headers)
            self.responses.append(response)
            return response

        urllib.request.HTTPSHandler.https_open = https_open
        return self

    def __exit__(self, *_args):
        urllib.request.HTTPSHandler.https_open = self._original
        return False


def run(responder, threshold=THRESHOLD):
    captured = CapturedHttps(responder)
    lines = []
    with captured:
        code = TOOL.perform(KEY_ID, SECRET, threshold, lines.append)
    return code, "\n".join(lines), captured


def flow(list_body, auth=None, auth_status=200, threshold=THRESHOLD):
    auth_body = json.dumps(authorize_payload() if auth is None else auth)

    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return auth_status, auth_body, None
        body = list_body(req) if callable(list_body) else list_body
        return 200, body, None

    return run(responder, threshold)


def list_calls(handler):
    return [call for call in handler.calls if call.full_url.endswith("/b2_list_file_versions")]


def insert_duplicate(document, key, raw_value):
    needle = '"' + key + '"'
    index = document.find(needle)
    assert index >= 0
    return document[:index] + needle + ": " + raw_value + ", " + document[index:]


def test_duplicate_json_keys_rejected():
    raw_auth = json.dumps(authorize_payload())
    auth_cases = (
        insert_duplicate(raw_auth, "accountId", '"other-account"'),
        insert_duplicate(raw_auth, "namePrefix", '"sec/"'),
    )
    for body in auth_cases:
        def responder(req, body=body):
            if req.full_url == TOOL.AUTHORIZE_URL:
                return 200, body, None
            raise AssertionError("list request followed a duplicate authorization key")

        code, text, handler = run(responder)
        assert code == 1
        assert text == "authorization response contained a duplicate JSON key"
        assert list_calls(handler) == []
        assert len(handler.calls) == 1
        assert "other-account" not in text
        assert "sec/" not in text
        assert SECRET not in text
        assert TOKEN not in text

    for listed in (
        insert_duplicate(page([version()]), "nextFileName", "null"),
        insert_duplicate(page([version()]), "retainUntilTimestamp", "1"),
    ):
        code, text, handler = flow(listed)
        assert code == 1
        assert text == "file version list contained a duplicate JSON key"
        assert len(list_calls(handler)) == 1
        assert len(handler.calls) == 2
        assert "every normal file version met" not in text
        assert "LIMITED RESULT" not in text
        assert SECRET not in text


def test_name_prefix_must_be_json_null():
    """namePrefix must be JSON null, which is the intended key configuration.

    An empty string, whitespace, and non-string values are different JSON
    values. They are not treated as equivalent to null.
    """
    doc = TOOL.validate_application_key.__doc__
    assert "intended key configuration" in doc
    assert "JSON null" in doc
    assert "does not treat an empty string" in doc
    assert "equivalent" in doc
    base = {
        "buckets": [{"id": TOOL.BUCKET_ID, "name": TOOL.BUCKET_NAME}],
        "capabilities": list(TOOL.CAPABILITIES),
        "namePrefix": None,
    }
    cases = (
        ("", "authorization name prefix was not unrestricted"),
        (" ", "authorization name prefix was not unrestricted"),
        (False, "application key field types were invalid"),
    )
    for prefix, expected in cases:
        payload = authorize_payload()
        payload["apiInfo"]["storageApi"]["allowed"] = dict(base, namePrefix=prefix)
        code, text, handler = flow(page([version()]), auth=payload)
        assert code == 1, prefix
        assert expected in text
        assert list_calls(handler) == []
        assert SECRET not in text


def test_list_body_rejects_fields_outside_the_allow_list():
    first = TOOL.list_body(None)
    assert first == {"bucketId": TOOL.BUCKET_ID, "maxFileCount": TOOL.MAX_FILE_COUNT}
    assert "prefix" not in first
    assert "delimiter" not in first
    continued = TOOL.list_body(("next-name", "next-id"))
    assert continued == {
        "bucketId": TOOL.BUCKET_ID,
        "maxFileCount": TOOL.MAX_FILE_COUNT,
        "startFileName": "next-name",
        "startFileId": "next-id",
    }
    for extra in (
        {"prefix": ""},
        {"delimiter": "/"},
        {"prefix": None, "delimiter": None},
        {"bucketName": TOOL.BUCKET_NAME},
    ):
        fields = {"bucketId": TOOL.BUCKET_ID, "maxFileCount": TOOL.MAX_FILE_COUNT, **extra}
        try:
            TOOL.finalize_list_body(fields, False)
        except TOOL.VerificationError as exc:
            assert str(exc) == "list request contained a field that is not allowed"
        else:
            raise AssertionError(extra)
    continued_fields = {
        "bucketId": TOOL.BUCKET_ID,
        "maxFileCount": TOOL.MAX_FILE_COUNT,
        "startFileName": "next-name",
        "startFileId": "next-id",
        "prefix": "sec/",
    }
    try:
        TOOL.finalize_list_body(continued_fields, True)
    except TOOL.VerificationError as exc:
        assert str(exc) == "list request contained a field that is not allowed"
    else:
        raise AssertionError("prefix on a continued page was accepted")
    for bad in (("", "next-id"), ("next-name", ""), ("", ""), ("next-name",), "next"):
        try:
            TOOL.list_body(bad)
        except TOOL.VerificationError as exc:
            assert str(exc) == "pagination continuation was malformed"
        else:
            raise AssertionError(bad)


def test_report_discloses_scan_consistency_limitation():
    code, text, handler = flow(page([version()]))
    assert code == 0
    assert TOOL.SCAN_LIMITATION in text
    assert "b2_list_file_versions does not provide an atomic snapshot" in text
    assert "Concurrent bucket changes during pagination can affect completeness" in text
    assert "This result is not a point-in-time snapshot" in text
    assert "every normal file version met the supplied threshold" in text
    assert len(list_calls(handler)) == 1
    code, text, _handler = flow(page([]), threshold=None)
    assert code == 1
    assert TOOL.SCAN_LIMITATION in text
    assert text.endswith("NO OBJECTS FOUND — per-object retention has not been verified.")
    source = (ROOT / "sec-fact-archive-b2-verify-object-retention-proposal.py").read_text(encoding="utf-8")
    assert "This result is not a point-in-time snapshot." in source
    for name in ("b2_lock_bucket", "b2_create_snapshot", "listFileVersionsSnapshot"):
        assert name not in source


class ChunkedBody:
    def __init__(self, parts, content_length=None):
        self.parts = list(parts)
        self.headers = email.message.Message()
        self.reads = 0
        if content_length is not None:
            self.headers["Content-Length"] = str(content_length)

    def read(self, amt=-1):
        self.reads += 1
        if not self.parts:
            return b""
        part = self.parts.pop(0)
        if amt is not None and isinstance(amt, int) and amt >= 0 and len(part) > amt:
            self.parts.insert(0, part[amt:])
            return part[:amt]
        return part


def test_oversized_response_rejected():
    limit = TOOL.MAX_RESPONSE_BYTES
    message = "response exceeded the maximum body size of " + str(limit) + " bytes"
    assert limit == 1000 * 16 * 1024
    assert "MAX_RESPONSE_BYTES = MAX_FILE_COUNT * MAX_VERSION_JSON_BYTES" in (
        ROOT / "sec-fact-archive-b2-verify-object-retention-proposal.py"
    ).read_text(encoding="utf-8")

    exact = ChunkedBody([b"abcdef"])
    assert TOOL.read_bounded(exact, 6) == b"abcdef"
    partial = ChunkedBody([b"abcd", b"ef"])
    try:
        TOOL.read_bounded(partial, 5)
    except TOOL.VerificationError as exc:
        assert str(exc) == "response exceeded the maximum body size of 5 bytes"
    else:
        raise AssertionError("partial body was returned")
    declared_small = ChunkedBody([b"0123456789"], content_length=limit + 1)
    try:
        TOOL.read_bounded(declared_small, limit)
    except TOOL.VerificationError as exc:
        assert str(exc) == message
    else:
        raise AssertionError("declared length was accepted")
    assert declared_small.reads == 0

    def declared(req):
        if req.full_url != TOOL.AUTHORIZE_URL:
            raise AssertionError("list request followed an oversized authorization response")
        return 200, b"{}", None, {"Content-Length": str(limit + 1)}

    code, text, handler = run(declared)
    assert code == 1
    assert text == message
    assert handler.responses[0].was_read is False
    assert list_calls(handler) == []
    assert len(handler.calls) == 1
    assert SECRET not in text

    def streamed(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        return 200, b"x" * (limit + 1), None

    code, text, handler = run(streamed)
    assert code == 1
    assert text == message
    assert "file version list was not valid JSON" not in text
    assert "every normal file version met" not in text
    assert len(list_calls(handler)) == 1
    assert len(handler.calls) == 2
    assert handler.responses[-1].was_read is True
    assert SECRET not in text
    assert TOKEN not in text


class TrackingBody:
    """Yields generated bytes and records every size the reader asks for."""

    def __init__(self, size, content_length=None):
        self.size = size
        self.offset = 0
        self.bytes_consumed = 0
        self.requested = []
        self.headers = email.message.Message()
        if content_length is not None:
            self.headers["Content-Length"] = str(content_length)

    def read(self, amt=-1):
        if amt is None or isinstance(amt, bool) or not isinstance(amt, int) or amt < 0:
            raise AssertionError("read was not bounded")
        self.requested.append(amt)
        available = self.size - self.offset
        take = amt if amt < available else available
        if take < 0:
            take = 0
        self.offset += take
        self.bytes_consumed += take
        return b"x" * take


def test_read_stops_one_byte_past_the_limit():
    limit = TOOL.MAX_RESPONSE_BYTES
    message = "response exceeded the maximum body size of " + str(limit) + " bytes"

    exact = TrackingBody(limit)
    assert TOOL.read_bounded(exact, limit) == b"x" * limit
    assert exact.bytes_consumed == limit
    assert exact.requested[-1] == 1
    assert sum(exact.requested[:-1]) == limit
    assert max(exact.requested[:-1]) <= TOOL.READ_CHUNK_BYTES

    one_over = TrackingBody(limit + 1)
    try:
        returned = TOOL.read_bounded(one_over, limit)
    except TOOL.VerificationError as exc:
        assert str(exc) == message
    else:
        raise AssertionError("partial body was returned (" + str(len(returned)) + " bytes)")
    assert one_over.bytes_consumed == limit + 1
    assert one_over.requested[-1] == 1
    assert sum(one_over.requested) == limit + 1

    much_larger = TrackingBody(limit + (TOOL.READ_CHUNK_BYTES * 4))
    try:
        returned = TOOL.read_bounded(much_larger, limit)
    except TOOL.VerificationError as exc:
        assert str(exc) == message
    else:
        raise AssertionError("partial body was returned (" + str(len(returned)) + " bytes)")
    assert much_larger.bytes_consumed == limit + 1
    assert much_larger.requested[-1] == 1
    assert sum(much_larger.requested) == limit + 1
    assert much_larger.size - much_larger.offset > TOOL.READ_CHUNK_BYTES

    declared = TrackingBody(limit + 100, content_length=limit + 1)
    try:
        returned = TOOL.read_bounded(declared, limit)
    except TOOL.VerificationError as exc:
        assert str(exc) == message
    else:
        raise AssertionError("declared length was accepted")
    assert declared.requested == []
    assert declared.bytes_consumed == 0

    overflow = limit + TOOL.READ_CHUNK_BYTES + 50

    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        return 200, b"y" * overflow, None

    code, text, handler = run(responder)
    assert code == 1
    assert text == message
    assert "every normal file version met the supplied threshold" not in text
    assert "LIMITED RESULT" not in text
    assert len(list_calls(handler)) == 1
    assert len(handler.calls) == 2
    assert handler.responses[-1].bytes_consumed == limit + 1
    assert SECRET not in text
    assert TOKEN not in text


def test_exact_authorization_and_bucket_scope():
    assert TOOL.CAPABILITIES == ["listFiles", "readFileRetentions"]
    assert TOOL.KEY_NAME == "AssetScore-Object-Retention-Verify"
    assert TOOL.BUCKET_ID == "cf197e4966354449ac280b14"
    code, text, handler = flow(page([version()]))
    assert code == 0
    assert len(handler.calls) == 2
    body = json.loads(list_calls(handler)[0].data.decode())
    assert body == {"bucketId": TOOL.BUCKET_ID, "maxFileCount": 1000}
    assert "retention mode: compliance" in text
    assert "every normal file version met the supplied threshold" in text
    assert SECRET not in text
    assert TOKEN not in text


def bucket_entry(bucket_id=None, name=None):
    return {"id": TOOL.BUCKET_ID if bucket_id is None else bucket_id, "name": TOOL.BUCKET_NAME if name is None else name}


def test_application_key_object_is_exact():
    code, text, handler = flow(page([version()]))
    assert code == 0
    assert len(list_calls(handler)) == 1
    allowed = authorize_payload()["apiInfo"]["storageApi"]["allowed"]
    assert set(allowed) == {"buckets", "capabilities", "namePrefix"}
    assert allowed["buckets"] == [{"id": TOOL.BUCKET_ID, "name": "AssetScore"}]
    assert allowed["namePrefix"] is None
    base = {
        "buckets": [bucket_entry()],
        "capabilities": list(TOOL.CAPABILITIES),
        "namePrefix": None,
    }
    cases = []
    for field in ("buckets", "capabilities", "namePrefix"):
        missing = dict(base)
        del missing[field]
        cases.append((missing, "application key fields were missing"))
    legacy = dict(base)
    legacy["bucketId"] = TOOL.BUCKET_ID
    legacy["bucketName"] = TOOL.BUCKET_NAME
    cases.append((legacy, "application key fields were unexpected"))
    cases.append((dict(base, buckets=[]), "authorization bucket scope did not match"))
    cases.append((dict(base, buckets=[bucket_entry(), bucket_entry("second-bucket", "Other")]), "authorization bucket scope did not match"))
    cases.append((dict(base, buckets=[bucket_entry("other-bucket-id")]), "authorization bucket scope did not match"))
    cases.append((dict(base, buckets=[bucket_entry(name="OtherBucket")]), "authorization bucket scope did not match"))
    cases.append((dict(base, buckets=[{"id": TOOL.BUCKET_ID, "name": TOOL.BUCKET_NAME, "extra": True}]), "authorization bucket scope did not match"))
    cases.append((dict(base, capabilities=["listFiles", "readFileRetentions", "readFiles"]), "authorization capabilities did not match"))
    cases.append((dict(base, capabilities=["listFiles"]), "authorization capabilities did not match"))
    cases.append((dict(base, capabilities=["listFiles", "listFiles"]), "authorization capabilities did not match"))
    cases.append((dict(base, capabilities=["writeFiles", "deleteFiles"]), "authorization capabilities did not match"))
    cases.append((dict(base, namePrefix="sec-fact-archive/"), "authorization name prefix was not unrestricted"))
    cases.append((dict(base, namePrefix=""), "authorization name prefix was not unrestricted"))
    cases.append((dict(base, namePrefix=" "), "authorization name prefix was not unrestricted"))
    cases.append((dict(base, capabilities="listFiles"), "application key field types were invalid"))
    cases.append((dict(base, capabilities=["listFiles", 1]), "application key field types were invalid"))
    cases.append((dict(base, buckets="not-a-list"), "authorization bucket scope did not match"))
    cases.append((dict(base, buckets=[{"id": 12, "name": TOOL.BUCKET_NAME}]), "application key field types were invalid"))
    cases.append((dict(base, buckets=[{"id": TOOL.BUCKET_ID, "name": None}]), "application key field types were invalid"))
    cases.append((dict(base, namePrefix=False), "application key field types were invalid"))
    for allowed, expected in cases:
        payload = authorize_payload()
        payload["apiInfo"]["storageApi"]["allowed"] = allowed
        code, text, handler = flow(page([version()]), auth=payload)
        assert code == 1, expected
        assert expected in text
        assert list_calls(handler) == []
        assert "OtherBucket" not in text
        assert "other-bucket-id" not in text
        assert "readFiles" not in text
        assert SECRET not in text
    for broken in (None, [], "allowed"):
        payload = authorize_payload()
        payload["apiInfo"] = {"storageApi": {"apiUrl": API_URL, "allowed": broken}}
        code, text, handler = flow(page([version()]), auth=payload)
        assert code == 1
        assert "authorization response did not include allowed" in text
        assert list_calls(handler) == []
    payload = authorize_payload()
    del payload["apiInfo"]
    code, text, handler = flow(page([version()]), auth=payload)
    assert code == 1
    assert "did not include" in text
    assert list_calls(handler) == []


def test_extra_or_missing_capabilities_rejected():
    for capabilities in (
        ["listFiles", "readFileRetentions", "readFiles"],
        ["listFiles"],
        ["writeFiles", "deleteFiles"],
    ):
        payload = authorize_payload(allowed={"capabilities": capabilities})
        code, text, handler = flow(page([version()]), auth=payload)
        assert code == 1
        assert "authorization capabilities did not match" in text
        assert list_calls(handler) == []
        assert "readFiles" not in text
        assert SECRET not in text


def test_wrong_bucket_rejected():
    payload = authorize_payload()
    payload["apiInfo"]["storageApi"]["allowed"]["buckets"] = [{"id": "other-bucket", "name": TOOL.BUCKET_NAME}]
    code, text, handler = flow(page([version()]), auth=payload)
    assert code == 1
    assert "authorization bucket scope did not match" in text
    assert "other-bucket" not in text
    assert list_calls(handler) == []


def test_empty_bucket_is_not_success():
    code, text, handler = flow(page([]), threshold=None)
    assert code == 1
    assert text.endswith("NO OBJECTS FOUND — per-object retention has not been verified.")
    assert "every normal file version" not in text
    assert "five" not in text
    assert len(list_calls(handler)) == 1


def test_compliance_retention_accepted():
    code, text, _handler = flow(page([version(mode="compliance", timestamp=THRESHOLD)]), threshold=None)
    assert code == 2
    assert "retention mode: compliance" in text
    assert "LIMITED RESULT" in text
    assert "The retention threshold was not verified." in text
    assert "every normal file version met the supplied threshold" not in text
    assert "five" not in text
    assert "1827" not in text


def test_governance_retention_rejected():
    code, text, _handler = flow(page([version(mode="governance")]))
    assert code == 1
    assert "retention mode was not compliance" in text
    assert "every normal file version met" not in text


def test_missing_file_retention_rejected():
    code, text, _handler = flow(page([version(retention="omit")]))
    assert code == 1
    assert "fileRetention was missing" in text


def test_null_or_malformed_retention_rejected():
    code, text, _handler = flow(page([version(retention="null-value")]))
    assert code == 1
    assert "fileRetention value was null or malformed" in text
    code, text, _handler = flow(page([version(retention="malformed")]))
    assert code == 1
    assert "fileRetention was malformed" in text
    code, text, _handler = flow(page([version(retention="unauthorized")]))
    assert code == 1
    assert "fileRetention was not readable" in text


def test_missing_or_invalid_timestamp_rejected():
    for timestamp in (None, 0, -1, True, 1.5):
        code, text, _handler = flow(page([version(timestamp=timestamp)]))
        assert code == 1
        assert "retainUntilTimestamp was missing or invalid" in text


def test_threshold_met_and_not_met():
    code, text, _handler = flow(page([version(timestamp=THRESHOLD)]), threshold=THRESHOLD)
    assert code == 0
    assert "minimum retainUntilTimestamp: " + str(THRESHOLD) in text
    assert "every normal file version met the supplied threshold" in text
    assert "LIMITED RESULT" not in text
    code, text, _handler = flow(page([version(timestamp=THRESHOLD - 1)]), threshold=THRESHOLD)
    assert code == 1
    assert "retainUntilTimestamp is below the supplied minimum" in text
    assert "every normal file version met" not in text
    assert "LIMITED RESULT" not in text


def test_invalid_caller_threshold_rejected():
    for value in (True, False, "1827", 1827.0, 0, -5):
        calls = []
        original = urllib.request.HTTPSHandler.https_open

        def https_open(_handler, req):
            calls.append(req.full_url)
            raise AssertionError("network open was attempted")

        urllib.request.HTTPSHandler.https_open = https_open
        try:
            lines = []
            code = TOOL.perform(KEY_ID, SECRET, value, lines.append)
        finally:
            urllib.request.HTTPSHandler.https_open = original
        assert code == 1
        assert lines == ["minimum retainUntilTimestamp was not a positive integer"]
        assert calls == []
        assert SECRET not in lines[0]


def test_pagination_across_pages():
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        body = json.loads(req.data.decode())
        if "startFileName" not in body:
            return 200, page([version(file_id="file-1", name="a.parquet")], "b.parquet", "file-2"), None
        assert body["startFileName"] == "b.parquet"
        assert body["startFileId"] == "file-2"
        assert body["bucketId"] == TOOL.BUCKET_ID
        return 200, page([version(file_id="file-2", name="b.parquet")]), None

    code, text, handler = run(responder)
    assert code == 0
    assert len(list_calls(handler)) == 2
    assert "normal file versions: 2" in text


def test_repeated_continuation_rejected():
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        body = json.loads(req.data.decode())
        if "startFileName" not in body:
            return 200, page([version(file_id="file-1")], "again", "token-1"), None
        return 200, page([version(file_id="file-2")], "again", "token-1"), None

    code, text, handler = run(responder)
    assert code == 1
    assert "pagination continuation was repeated" in text
    assert len(list_calls(handler)) == 2
    assert "every normal file version met" not in text


def test_duplicate_file_ids_rejected():
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        body = json.loads(req.data.decode())
        if "startFileName" not in body:
            return 200, page([version(file_id="same-id")], "next", "same-id"), None
        return 200, page([version(file_id="same-id", name="other.parquet")]), None

    code, text, handler = run(responder)
    assert code == 1
    assert "duplicate file id was returned" in text
    assert len(list_calls(handler)) == 2


def test_hide_markers_reported_separately():
    files = [version(file_id="file-1"), version(file_id="hide-1", name="part-0000.parquet", action="hide", retention="omit")]
    code, text, _handler = flow(page(files))
    assert code == 0
    assert "normal file versions: 1" in text
    assert "hide markers: 1" in text
    code, text, _handler = flow(page([version(file_id="hide-1", action="hide", retention="omit")]))
    assert code == 1
    assert "NO NORMAL FILE VERSIONS FOUND — per-object retention has not been verified." in text
    assert "hide markers: 1" in text


def test_folder_entries_reported_separately():
    files = [version(), version(file_id=None, name="archive/", action="folder", retention="omit")]
    code, text, _handler = flow(page(files))
    assert code == 0
    assert "folder entries: 1" in text
    assert "normal file versions: 1" in text
    code, text, _handler = flow(page([version(name="archive/", action="folder", retention="omit")]))
    assert code == 1
    assert "NO NORMAL FILE VERSIONS FOUND — per-object retention has not been verified." in text


def test_redirect_rejected_without_second_request():
    def responder(_req):
        return 302, "go-away " + SECRET, "https://evil.example/steal"

    code, text, handler = run(responder)
    assert code == 1
    assert text == "HTTP 302 redirect rejected"
    assert len(handler.calls) == 1
    assert handler.responses[0].was_read is False
    assert handler.responses[0].was_closed is True
    assert SECRET not in text
    assert "evil.example" not in text


def test_timeout_and_network_fail_without_retry():
    def timeout(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        raise TimeoutError("timed out " + SECRET)

    code, text, handler = run(timeout)
    assert code == 1
    assert "timed out. No retry was attempted." in text
    assert len(list_calls(handler)) == 1
    assert SECRET not in text

    def network(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        raise OSError("network " + TOKEN)

    code, text, handler = run(network)
    assert code == 1
    assert "network error. No retry was attempted." in text
    assert len(list_calls(handler)) == 1
    assert TOKEN not in text


def test_tls_context_is_verifying():
    transport = TOOL.Transport()
    handlers = [item for item in transport.opener.handlers if isinstance(item, urllib.request.HTTPSHandler)]
    assert len(handlers) == 1
    handler = handlers[0]
    assert handler._context is transport.ssl_context
    assert handler._context.verify_mode == ssl.CERT_REQUIRED
    assert handler._context.check_hostname is True
    assert handler._check_hostname is not False
    redirects = [item for item in transport.opener.handlers if isinstance(item, urllib.request.HTTPRedirectHandler)]
    assert len(redirects) == 1
    assert isinstance(redirects[0], TOOL.RejectRedirectHandler)
    assert transport.opener.handle_open["https"] == [handler]
    seen = {}

    def https_open(req):
        seen["url"] = req.full_url
        seen["context"] = handler._context
        raise TOOL.VerificationError("stopped before the socket")

    handler.https_open = https_open
    try:
        transport.request("b2_authorize_account", TOOL.AUTHORIZE_URL, {}, None)
    except TOOL.VerificationError as exc:
        assert str(exc) == "stopped before the socket"
    else:
        raise AssertionError("authorize request left the process")
    assert seen["url"] == TOOL.AUTHORIZE_URL
    assert seen["context"] is handler._context
    assert seen["context"].verify_mode == ssl.CERT_REQUIRED
    assert seen["context"].check_hostname is True
    assert transport.timeout == 30


def test_list_envelope_requires_pagination_fields_only():
    extra = json.dumps({
        "files": [version()],
        "nextFileName": None,
        "nextFileId": None,
        "futureField": {"ignored": True},
    })
    code, text, handler = flow(extra)
    assert code == 0
    assert "every normal file version met the supplied threshold" in text
    assert len(list_calls(handler)) == 1
    missing = json.dumps({"files": [version()], "nextFileName": None})
    code, text, handler = flow(missing)
    assert code == 1
    assert text == "file version list did not have the required structure"
    assert len(list_calls(handler)) == 1


def test_malformed_json_and_unknown_action_fail_closed():
    def bad_auth(_req):
        return 200, "{", None

    code, text, handler = run(bad_auth)
    assert code == 1
    assert text == "authorization response was not valid JSON"
    assert list_calls(handler) == []
    assert len(handler.calls) == 1

    code, text, handler = flow("{")
    assert code == 1
    assert text == "file version list was not valid JSON"
    assert len(list_calls(handler)) == 1
    assert len(handler.calls) == 2

    code, text, handler = flow(page([version(action="copy", retention="omit")]))
    assert code == 1
    assert text == "file action was not a documented list action"
    assert len(list_calls(handler)) == 1
    assert "every normal file version met the supplied threshold" not in text
    assert "LIMITED RESULT" not in text


def test_non_string_action_fails_closed():
    for action in (["upload"], {"value": "upload"}):
        code, text, handler = flow(page([version(action=action, retention="omit")]))
        assert code == 1
        assert text == "file action was not a documented list action"
        assert len(list_calls(handler)) == 1
        assert "every normal file version met the supplied threshold" not in text
        assert "LIMITED RESULT" not in text


def test_credentials_never_appear_in_output():
    code, text, _handler = flow(page([version()]))
    assert SECRET not in text
    assert TOKEN not in text
    assert "Authorization" not in text
    lines = []
    rejected = TOOL.main(["script", SECRET], write=lines.append)
    assert rejected == 1
    assert SECRET not in "\n".join(lines)


def test_only_two_operations_are_allowed():
    opened = []
    original = urllib.request.HTTPSHandler.https_open

    def https_open(_handler, req):
        opened.append(req.full_url)
        raise AssertionError("network open was attempted")

    urllib.request.HTTPSHandler.https_open = https_open
    try:
        for operation in (
            "b2_download_file_by_id",
            "b2_download_file_by_name",
            "b2_get_file_info",
            "b2_get_upload_url",
            "b2_upload_file",
            "b2_delete_file_version",
            "b2_hide_file",
            "b2_update_file_retention",
            "b2_create_key",
        ):
            try:
                TOOL.Transport().request(operation, TOOL.AUTHORIZE_URL, {}, None)
            except TOOL.VerificationError as exc:
                assert str(exc) == "operation is not allowed"
            else:
                raise AssertionError(operation + " was allowed")
    finally:
        urllib.request.HTTPSHandler.https_open = original
    assert opened == []
    source = (ROOT / "sec-fact-archive-b2-verify-object-retention-proposal.py").read_text(encoding="utf-8")
    for name in (
        "b2_download_file_by_id",
        "b2_download_file_by_name",
        "b2_get_file_info",
        "b2_get_upload_url",
        "b2_upload_file",
        "b2_delete_file_version",
        "b2_hide_file",
        "b2_update_file_retention",
        "os.environ",
        ".env",
    ):
        assert name not in source
    assert "getpass.getpass" in source


TESTS = [
    test_duplicate_json_keys_rejected,
    test_name_prefix_must_be_json_null,
    test_list_body_rejects_fields_outside_the_allow_list,
    test_report_discloses_scan_consistency_limitation,
    test_oversized_response_rejected,
    test_read_stops_one_byte_past_the_limit,
    test_exact_authorization_and_bucket_scope,
    test_application_key_object_is_exact,
    test_extra_or_missing_capabilities_rejected,
    test_wrong_bucket_rejected,
    test_empty_bucket_is_not_success,
    test_compliance_retention_accepted,
    test_governance_retention_rejected,
    test_missing_file_retention_rejected,
    test_null_or_malformed_retention_rejected,
    test_missing_or_invalid_timestamp_rejected,
    test_threshold_met_and_not_met,
    test_invalid_caller_threshold_rejected,
    test_pagination_across_pages,
    test_repeated_continuation_rejected,
    test_duplicate_file_ids_rejected,
    test_hide_markers_reported_separately,
    test_folder_entries_reported_separately,
    test_redirect_rejected_without_second_request,
    test_timeout_and_network_fail_without_retry,
    test_list_envelope_requires_pagination_fields_only,
    test_malformed_json_and_unknown_action_fail_closed,
    test_non_string_action_fails_closed,
    test_tls_context_is_verifying,
    test_credentials_never_appear_in_output,
    test_only_two_operations_are_allowed,
]


def main():
    failed = 0
    for test in TESTS:
        try:
            test()
        except Exception as exc:
            failed += 1
            print(f"FAIL {test.__name__}: {type(exc).__name__}: {exc}")
        else:
            print(f"PASS {test.__name__}")
    print(f"{len(TESTS) - failed} passed, {failed} failed, {len(TESTS)} total")
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
