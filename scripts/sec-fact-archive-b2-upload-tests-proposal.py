"""Synthetic tests for the B2 upload proposal. They do not use the network."""

import hashlib
import importlib.util
import os
import socket
import ssl
import urllib.error
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent
APPROVED = 1893456000000
READ_TOKEN = "synthetic_read_account_token"
UPLOAD_ACCOUNT_TOKEN = "synthetic_upload_account_token"
UPLOAD_URL_TOKEN = "synthetic_upload_url_token"
PADDED_TOKEN = "4_0028bc628f87f040000000001_019e8f5e_263f9e_upld_Yr3aQphj7BktivNK60zSnoh6UDU="
UNPADDED_TOKEN = "2_20151009170037_f504a0f39a0f4e657337e624_9754dde94359bd7b8f1445c8f4cc1a231a33f714_upld"
QUERY_UPLOAD_URL = (
    "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file"
    "?cvt=c001_v0001005_t0027&bucket=cf197e4966354449ac280b14"
)
UPLOAD_URL = (
    "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/"
    + "cf197e4966354449ac280b14/c001_v0001005_t0003"
)


class SkipTest(Exception):
    pass


def load():
    path = ROOT / "sec-fact-archive-b2-upload-proposal.py"
    spec = importlib.util.spec_from_file_location("sec_fact_archive_b2_upload", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _ImportSocket:
    def __init__(self, *args, **kwargs):
        raise AssertionError("import opened a network socket")


_ORIGINAL_SOCKET = socket.socket
socket.socket = _ImportSocket
try:
    TOOL = load()
finally:
    socket.socket = _ORIGINAL_SOCKET


def digest(text):
    return hashlib.sha256(text).hexdigest()


def manifest():
    names = TOOL.expected_names()
    bodies = {
        "part-0000.parquet": b"abc",
        "part-0001.parquet": b"one",
        "part-0002.parquet": b"two",
    }
    parts = []
    used = 0
    for name in names[:-1]:
        body = bodies.get(name, b"x")
        parts.append({"filename": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()})
        used += len(body)
    last = TOOL.BYTE_COUNT - used
    parts.append({"filename": names[-1], "bytes": last, "sha256": digest(b"last")})
    return {
        "archiveId": TOOL.ARCHIVE_ID,
        "schemaVersion": TOOL.SCHEMA_VERSION,
        "partCount": TOOL.PART_COUNT,
        "rowCount": TOOL.ROW_COUNT,
        "bytes": TOOL.BYTE_COUNT,
        "parts": parts,
    }


def record_for(name, body):
    return {"filename": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}


def at(moment):
    return lambda: moment


def assert_same_token(found, expected):
    if type(found) is not str or type(expected) is not str or found == "" or found != expected:
        raise AssertionError("authorization header did not match the synthetic token")


def upload_payload(name, body, file_id):
    return {
        "fileId": file_id,
        "fileName": TOOL.object_name(name),
        "contentLength": str(len(body)),
        "contentSha1": hashlib.sha1(body).hexdigest(),
        "action": "upload",
    }


class Scripted:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def upload(self, request):
        assert "body" not in request
        self.calls.append(request)
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


def test_manifest_validation_accepts_exact_archive():
    records = TOOL.validate_manifest(manifest())
    assert len(records) == 65
    assert records[0]["filename"] == "part-0000.parquet"
    assert records[-1]["filename"] == "part-0064.parquet"
    assert sum(item["bytes"] for item in records) == TOOL.BYTE_COUNT


def test_manifest_rejects_missing_duplicate_reordered_and_unexpected_names():
    payload = manifest()
    missing = dict(payload)
    missing["parts"] = payload["parts"][:-1]
    reordered = dict(payload)
    reordered["parts"] = [payload["parts"][1], payload["parts"][0]] + payload["parts"][2:]
    duplicate = dict(payload)
    duplicate["parts"] = [payload["parts"][0]] + payload["parts"][:-1]
    unexpected = dict(payload)
    unexpected["parts"] = [{"filename": "part-0065.parquet", "bytes": 1, "sha256": digest(b"x")}] + payload["parts"][1:]
    for candidate in (missing, reordered, duplicate, unexpected):
        try:
            TOOL.validate_manifest(candidate)
        except TOOL.UploadError:
            pass
        else:
            raise AssertionError("invalid manifest was accepted")


def test_wrong_size_and_sha256_rejected():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    try:
        TOOL.confirm_part(dict(record, bytes=4), TOOL.hash_bytes(body))
    except TOOL.UploadError as exc:
        assert "did not match" in str(exc)
    else:
        raise AssertionError("wrong size was accepted")
    try:
        TOOL.confirm_part(dict(record, sha256="0" * 64), TOOL.hash_bytes(body))
    except TOOL.UploadError as exc:
        assert "did not match" in str(exc)
    else:
        raise AssertionError("wrong sha256 was accepted")


def test_reparse_point_is_not_hashed():
    opened = TOOL.OpenedFile(b"secret-reparse", 0x400, 1)

    def opener(directory, name):
        return opened

    try:
        TOOL.measure_part(".", "part-0000.parquet", opener)
    except TOOL.UploadError as exc:
        assert str(exc) == "part file was a reparse point"
    else:
        raise AssertionError("reparse point was accepted")
    assert opened.closed is True
    assert opened._offset == 0


def test_real_file_symlink_rejected_or_skipped():
    with TemporaryDirectory() as folder:
        root = Path(folder)
        outside = root / "outside.bin"
        outside.write_bytes(b"outside-bytes")
        parts = root / "parts"
        parts.mkdir()
        link = parts / "part-0000.parquet"
        try:
            os.symlink(outside, link)
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
            raise SkipTest("file symlink was not created: Windows error 1314") from exc
        try:
            TOOL.measure_part(parts, "part-0000.parquet")
        except TOOL.UploadError as exc:
            assert "reparse" in str(exc) or "symbolic" in str(exc)
        else:
            raise AssertionError("symlink was hashed")


def test_missing_retention_policy_fails_closed():
    assert TOOL.APPROVED_RETAIN_UNTIL_MS is None
    try:
        TOOL.approved_retain_until()
    except TOOL.PolicyError as exc:
        assert "not been supplied" in str(exc)
        assert "1,827" in str(exc)
    else:
        raise AssertionError("missing retention policy was accepted")
    transport = Scripted([])
    try:
        TOOL.execute()
    except SystemExit:
        raise AssertionError("execute tried to exit through SystemExit")
    assert transport.calls == []


def test_governance_and_bad_timestamp_rejected():
    try:
        TOOL.validate_retention("governance", APPROVED, APPROVED)
    except TOOL.UploadError as exc:
        assert "compliance" in str(exc)
    else:
        raise AssertionError("governance was accepted")
    for value in (True, "1893456000000", 1.5, 0, -1):
        try:
            TOOL.validate_retention("compliance", value, APPROVED)
        except TOOL.UploadError:
            pass
        else:
            raise AssertionError("malformed timestamp was accepted: " + repr(value))
    try:
        TOOL.validate_retention("compliance", APPROVED - 1, APPROVED)
    except TOOL.UploadError as exc:
        assert "below" in str(exc)
    else:
        raise AssertionError("incorrect timestamp was accepted")
    assert TOOL.validate_retention("compliance", APPROVED + 1, APPROVED) == APPROVED + 1


def test_missing_retention_headers_rejected():
    headers = TOOL.build_upload_headers("part-0000.parquet", 3, hashlib.sha1(b"abc").hexdigest(), "compliance", APPROVED, APPROVED)
    assert headers["X-Bz-File-Retention-Mode"] == "compliance"
    assert headers["X-Bz-Content-Sha1"] == hashlib.sha1(b"abc").hexdigest()
    assert headers["X-Bz-Content-Sha1"] != headers["X-Bz-File-Name"]
    del headers["X-Bz-File-Retention-Retain-Until-Timestamp"]
    try:
        TOOL.require_upload_headers(headers)
    except TOOL.UploadError as exc:
        assert "missing" in str(exc)
    else:
        raise AssertionError("missing retention header was accepted")


def test_existing_object_stops_before_upload():
    try:
        TOOL.reject_existing([{"fileName": TOOL.object_name("part-0000.parquet"), "action": "upload"}])
    except TOOL.UploadError as exc:
        assert "already exists" in str(exc)
    else:
        raise AssertionError("existing object was accepted")
    TOOL.reject_existing([])


def test_http_error_redirect_and_timeout():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    release_part("part-0000.parquet")
    timeout = Scripted([TimeoutError("timed out")])
    try:
        TOOL.upload_one(timeout, upload_target(), ".", record, APPROVED, opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1), clock=at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("timeout was accepted")
    assert len(timeout.calls) == 1
    release_part("part-0000.parquet")
    http = Scripted([urllib.error.HTTPError(UPLOAD_URL, 400, "bad", {}, None)])
    try:
        TOOL.upload_one(http, upload_target(), ".", record, APPROVED, opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1), clock=at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
        assert UPLOAD_URL not in str(exc)
    else:
        raise AssertionError("HTTP 400 was accepted")
    closed = {"value": False}
    read = {"value": False}

    class Body:
        def close(self):
            closed["value"] = True

        def read(self):
            read["value"] = True
            return b"secret"

    release_part("part-0000.parquet")
    error = urllib.error.HTTPError(UPLOAD_URL, 302, "found", {}, Body())
    redirect = Scripted([error])
    try:
        TOOL.upload_one(redirect, upload_target(), ".", record, APPROVED, opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1), clock=at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "redirect" in str(exc)
    else:
        raise AssertionError("redirect was accepted")
    assert closed["value"] is True
    assert read["value"] is False
    release_part("part-0000.parquet")
    server = Scripted([urllib.error.HTTPError(UPLOAD_URL, 503, "unavailable", {}, None)])
    try:
        TOOL.upload_one(server, upload_target(), ".", record, APPROVED, opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1), clock=at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("HTTP 503 was retried or accepted")
    assert len(server.calls) == 1


def test_malformed_upload_response_is_ambiguous():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    transport = Scripted([{"fileId": "", "contentLength": 3, "contentSha1": hashlib.sha1(body).hexdigest()}])
    try:
        TOOL.upload_one(transport, upload_target(), ".", record, APPROVED, opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1), clock=at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("malformed upload response was accepted")
    assert len(transport.calls) == 1


def test_partial_failure_stops_and_does_not_hide():
    first = b"abc"
    second = b"one"
    records = TOOL._require_session()["records"]
    bodies = {"part-0000.parquet": first, "part-0001.parquet": second}
    opened_names = []
    transport = Scripted([
        upload_payload("part-0000.parquet", first, "file-1"),
        TimeoutError("timed out"),
        upload_payload("part-0002.parquet", b"three", "file-3"),
    ])

    def opener(directory, name):
        opened_names.append(name)
        return TOOL.OpenedFile(bodies[name], 0x20, 1)

    try:
        TOOL.upload_all(transport, upload_target(), ".", records, APPROVED, opener, at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "not complete" in str(exc)
        assert isinstance(exc.__cause__, TOOL.AmbiguousOutcome)
    else:
        raise AssertionError("partial upload was reported complete")
    assert len(transport.calls) == 2
    assert opened_names == ["part-0000.parquet", "part-0001.parquet"]
    operations = TOOL.planned_operations(65)
    assert "b2_hide_file" not in operations
    assert "b2_delete_file_version" not in operations
    assert set(operations) <= TOOL.ALLOWED_OPERATIONS


def test_verification_rejects_missing_retention_and_pagination_errors():
    body = b"abc"
    name = TOOL.object_name("part-0000.parquet")
    good = {
        "files": [{
            "bucketId": TOOL.BUCKET_ID,
            "fileName": name,
            "fileId": "file-1",
            "action": "upload",
            "contentLength": 3,
            "contentSha1": hashlib.sha1(body).hexdigest(),
            "fileRetention": {"isClientAuthorizedToRead": True, "value": {"mode": "compliance", "retainUntilTimestamp": APPROVED}},
        }],
        "nextFileName": None,
        "nextFileId": None,
    }
    records = TOOL._require_session()["records"]
    sha1s = {"part-0000.parquet": hashlib.sha1(body).hexdigest()}
    auth = TOOL.validate_authorization(authorization("read"), "read")
    try:
        TOOL.verify_versions([exchange(good, auth)], records, sha1s, APPROVED)
    except TOOL.UploadError as exc:
        assert "object names" in str(exc)
    else:
        raise AssertionError("a partial listing verified the whole archive")
    missing = dict(good)
    missing["files"] = [dict(good["files"][0], fileRetention={"isClientAuthorizedToRead": True, "value": None})]
    try:
        TOOL.verify_versions([exchange(missing, auth)], records, sha1s, APPROVED)
    except TOOL.UploadError as exc:
        assert "retention" in str(exc)
    else:
        raise AssertionError("missing retention was accepted")
    try:
        TOOL.verify_versions(
            [exchange({"files": [], "nextFileName": None, "nextFileId": None}, auth)],
            TOOL._require_session()["records"],
            sha1s,
            APPROVED,
        )
    except TOOL.UploadError as exc:
        assert exc.args[0] == TOOL.EMPTY_VERIFICATION
    else:
        raise AssertionError("empty listing was accepted")
    try:
        TOOL.verify_versions([exchange(good, auth)], records, sha1s, None)
    except TOOL.PolicyError as exc:
        assert "NO APPROVED RETENTION THRESHOLD" in str(exc)
    else:
        raise AssertionError("unapproved threshold was accepted")
    repeated = {
        "files": [good["files"][0]],
        "nextFileName": "again",
        "nextFileId": "same",
    }
    try:
        TOOL.collect_versions([repeated, repeated])
    except TOOL.UploadError as exc:
        assert "repeated" in str(exc)
    else:
        raise AssertionError("repeated continuation was accepted")
    duplicate = {
        "files": [good["files"][0], dict(good["files"][0])],
        "nextFileName": None,
        "nextFileId": None,
    }
    try:
        TOOL.collect_versions([duplicate])
    except TOOL.UploadError as exc:
        assert "duplicated" in str(exc)
    else:
        raise AssertionError("duplicate file id was accepted")


def test_transport_uses_verified_tls_and_import_does_not_connect():
    transport = TOOL.Transport()
    assert transport.ssl_context.verify_mode == ssl.CERT_REQUIRED
    assert transport.ssl_context.check_hostname is True
    try:
        transport.upload({"operation": "b2_upload_file"})
    except TOOL.UploadError as exc:
        assert "not authorized" in str(exc)
    else:
        raise AssertionError("transport upload was authorized")
    assert TOOL.execute() == 2


def authorization(role, account="account-1", bucket_id=None, bucket_name=None, capabilities=None, api_url=None, token=None):
    if capabilities is None:
        capabilities = TOOL.READ_CAPABILITIES if role == "read" else TOOL.UPLOAD_CAPABILITIES
    if token is None:
        token = READ_TOKEN if role == "read" else UPLOAD_ACCOUNT_TOKEN
    return {
        "accountId": account,
        "authorizationToken": token,
        "apiInfo": {"storageApi": {
            "apiUrl": "https://api001.backblazeb2.com" if api_url is None else api_url,
            "allowed": {
                "buckets": [{"id": TOOL.BUCKET_ID if bucket_id is None else bucket_id, "name": TOOL.BUCKET_NAME if bucket_name is None else bucket_name}],
                "capabilities": list(capabilities),
                "namePrefix": None,
            },
        }},
    }


def fixture(payload, request, operation):
    return TOOL.SyntheticResponse(payload, request, operation)


def upload_target(url=UPLOAD_URL, token=UPLOAD_URL_TOKEN):
    request = TOOL.build_get_upload_url_request(TOOL.session_upload_auth())
    payload = {
        "bucketId": TOOL.BUCKET_ID,
        "uploadUrl": url,
        "authorizationToken": token,
    }
    return TOOL.parse_upload_url_response(fixture(payload, request, "b2_get_upload_url"), request)


def exchange(response, auth=None, start=None):
    return {"request": TOOL.build_list_request(TOOL.session_read_auth(), start), "response": response}


def test_authorization_allowlists_and_key_separation():
    read_auth = TOOL.validate_authorization(authorization("read"), "read")
    upload_auth = TOOL.validate_authorization(authorization("upload"), "upload")
    assert TOOL.same_account(read_auth, upload_auth) == "account-1"
    assert read_auth["capabilities"] == ["listFiles", "readFileRetentions"]
    assert upload_auth["capabilities"] == ["writeFiles", "writeFileRetentions"]
    for payload in (
        authorization("read", capabilities=["listFiles", "readFileRetentions", "readFiles"]),
        authorization("upload", capabilities=["writeFiles"]),
        authorization("read", bucket_id="other"),
        authorization("read", bucket_name="Other"),
        authorization("read", api_url="http://api001.backblazeb2.com"),
        authorization("read", api_url="https://user@api001.backblazeb2.com"),
        authorization("read", api_url="https://api001.backblazeb2.com/extra"),
    ):
        try:
            role = "upload" if payload["apiInfo"]["storageApi"]["allowed"]["capabilities"] == ["writeFiles"] else "read"
            TOOL.validate_authorization(payload, role)
        except TOOL.UploadError:
            pass
        else:
            raise AssertionError("invalid authorization was accepted")
    listed = TOOL.build_list_request(TOOL.session_read_auth())
    upload_url = TOOL.build_get_upload_url_request(TOOL.session_upload_auth())
    assert listed["headers"]["Content-Type"] == "application/json"
    assert_same_token(listed["headers"]["Authorization"], TOOL.session_read_auth()["authorizationToken"])
    assert_same_token(upload_url["headers"]["Authorization"], TOOL.session_upload_auth()["authorizationToken"])
    assert listed["keyRole"] == "read" and listed["body"]["prefix"] == TOOL.OBJECT_PREFIX
    assert upload_url["keyRole"] == "upload"
    try:
        TOOL.assert_key_separation({"operation": "b2_upload_file", "keyRole": "read"})
    except TOOL.UploadError as exc:
        assert "read-only" in str(exc)
    else:
        raise AssertionError("read key was allowed to upload")
    try:
        TOOL.assert_key_separation({"operation": "b2_list_file_versions", "keyRole": "upload"})
    except TOOL.UploadError as exc:
        assert "upload key" in str(exc)
    else:
        raise AssertionError("upload key was allowed to list")
    try:
        TOOL.same_account(read_auth, TOOL.validate_authorization(authorization("upload", account="other"), "upload"))
    except TOOL.UploadError as exc:
        assert "account identity" in str(exc)
    else:
        raise AssertionError("mismatched accounts were accepted")


def test_preflight_prefix_pagination_and_incomplete_listing():
    auth = TOOL.validate_authorization(authorization("read"), "read")
    empty = {"files": [], "nextFileName": None, "nextFileId": None}
    assert TOOL.finish_preflight([exchange(empty, auth)]) == []
    first = {
        "files": [{"fileName": TOOL.object_name("part-0000.parquet"), "fileId": "id-1", "action": "upload"}],
        "nextFileName": "more",
        "nextFileId": "id-2",
    }
    try:
        TOOL.finish_preflight([exchange(first, auth)])
    except TOOL.UploadError as exc:
        assert "incomplete" in str(exc)
    else:
        raise AssertionError("incomplete listing was treated as empty")
    outside = {"files": [{"fileName": "other", "fileId": "id-9", "action": "upload"}], "nextFileName": None, "nextFileId": None}
    try:
        TOOL.finish_preflight([exchange(outside, auth)])
    except TOOL.UploadError as exc:
        assert "prefix" in str(exc) or "already exists" in str(exc)
    else:
        raise AssertionError("object outside the prefix was ignored")
    request = TOOL.build_list_request(TOOL.session_read_auth(), ("more", "id-2"))
    assert request["body"]["prefix"] == TOOL.OBJECT_PREFIX
    assert request["body"]["startFileName"] == "more"


def test_file_gate_and_final_path():
    for attributes, file_type in ((0x400, 1), (0x10, 1), (0x40, 1), (0x20, 2)):
        try:
            TOOL.gate_file(attributes, file_type)
        except TOOL.UploadError:
            pass
        else:
            raise AssertionError("unsafe file was accepted")
    try:
        TOOL.require_final_child(r"C:\elsewhere\part-0000.parquet", r"C:\parts", "part-0000.parquet")
    except TOOL.UploadError as exc:
        assert "escaped" in str(exc)
    else:
        raise AssertionError("substituted path was accepted")


def test_hash_stream_keeps_one_chunk():
    seen = []

    def read(size):
        seen.append(size)
        if len(seen) == 1:
            return b"abc"
        return b""

    assert TOOL.hash_stream(read) == TOOL.hash_bytes(b"abc")
    assert seen[0] == TOOL.CHUNK_BYTES
    stream = TOOL.OpenedFile(b"abc", 0x20, 1)
    request = TOOL.build_upload_request(
        upload_target(), "part-0000.parquet", 3, hashlib.sha1(b"abc").hexdigest(), APPROVED, APPROVED, stream, APPROVED - 1,
    )
    assert request["stream"] is stream
    assert "body" not in request
    assert request["headers"]["X-Bz-Content-Sha1"] == hashlib.sha1(b"abc").hexdigest()
    assert request["headers"]["X-Bz-File-Retention-Mode"] == "compliance"
    assert request["contentLength"] == 3


def test_execute_refuses_even_with_arguments():
    calls = []

    class Guard:
        def upload(self, request):
            calls.append(request)

    assert TOOL.execute(["--upload"]) == 2
    assert calls == []
    assert TOOL.APPROVED_RETAIN_UNTIL_MS is None


def test_authorize_endpoint_is_exact_and_api_url_stays_separate():
    read_request = TOOL.build_authorize_request("read")
    upload_request = TOOL.build_authorize_request("upload")
    assert read_request["url"] == TOOL.AUTHORIZE_URL
    assert upload_request["url"] == TOOL.AUTHORIZE_URL
    assert read_request["method"] == "GET" and upload_request["method"] == "GET"
    assert read_request["keyRole"] == "read" and upload_request["keyRole"] == "upload"
    try:
        TOOL.validate_api_url(TOOL.AUTHORIZE_URL)
    except TOOL.UploadError as exc:
        assert "rejected" in str(exc)
    else:
        raise AssertionError("returned API URL rule accepted the fixed authorization endpoint")
    assert TOOL.validate_api_url("https://api001.backblazeb2.com") == "https://api001.backblazeb2.com"
    for url in (
        "http://api.backblazeb2.com/b2api/v4/b2_authorize_account",
        "https://user:secret@api.backblazeb2.com/b2api/v4/b2_authorize_account",
        "https://api.backblazeb2.com/b2api/v4/b2_authorize_account?x=1",
        "https://api.backblazeb2.com/b2api/v4/b2_authorize_account#frag",
        "https://api.backblazeb2.com:8443/b2api/v4/b2_authorize_account",
        "https://api001.backblazeb2.com/b2api/v4/b2_authorize_account",
        "https://api.backblazeb2.com/b2api/v3/b2_authorize_account",
        "https://api.backblazeb2.com/",
    ):
        try:
            TOOL.validate_authorize_endpoint(url)
        except TOOL.UploadError as exc:
            assert str(exc) == "authorization endpoint was rejected"
        else:
            raise AssertionError("malformed authorization endpoint was accepted")
    for url in (
        "http://api001.backblazeb2.com",
        "https://user@api001.backblazeb2.com",
        "https://api001.backblazeb2.com/extra",
        "https://api001.backblazeb2.com?x=1",
        "https://api001.backblazeb2.com#frag",
        "https://api001.backblazeb2.com:80",
        "https://api.backblazeb2.com",
        TOOL.AUTHORIZE_URL,
    ):
        try:
            TOOL.validate_api_url(url)
        except TOOL.UploadError as exc:
            assert "rejected" in str(exc)
        else:
            raise AssertionError("malformed API URL was accepted")


def test_authorization_tokens_are_required_and_separated():
    read_auth = TOOL.validate_authorization(authorization("read"), "read")
    upload_auth = TOOL.validate_authorization(authorization("upload"), "upload")
    assert read_auth["tokenKind"] == "account"
    assert upload_auth["tokenKind"] == "account"
    assert READ_TOKEN not in repr(read_auth)
    assert UPLOAD_ACCOUNT_TOKEN not in repr(upload_auth)
    assert "<redacted>" in repr(read_auth)
    listed = TOOL.build_list_request(TOOL.session_read_auth())
    upload_url = TOOL.build_get_upload_url_request(TOOL.session_upload_auth())
    assert_same_token(listed["headers"]["Authorization"], TOOL.session_read_auth()["authorizationToken"])
    assert_same_token(upload_url["headers"]["Authorization"], TOOL.session_upload_auth()["authorizationToken"])
    target = upload_target()
    assert target["tokenKind"] == "upload"
    assert UPLOAD_URL_TOKEN not in repr(target)
    stream = TOOL.OpenedFile(b"abc", 0x20, 1)
    request = TOOL.build_upload_request(
        target, "part-0000.parquet", 3, hashlib.sha1(b"abc").hexdigest(), APPROVED, APPROVED, stream, APPROVED - 1,
    )
    assert_same_token(request["headers"]["Authorization"], target["authorizationToken"])
    if request["headers"]["Authorization"] == listed["headers"]["Authorization"]:
        raise AssertionError("upload request used the read-only account token")
    if upload_url["headers"]["Authorization"] == request["headers"]["Authorization"]:
        raise AssertionError("upload request used the account token from b2_get_upload_url")
    for auth, builder in ((upload_auth, TOOL.build_list_request), (target, TOOL.build_list_request)):
        try:
            builder(auth)
        except TOOL.UploadError as exc:
            assert "token" in str(exc) or "upload key" in str(exc) or "not issued" in str(exc)
        else:
            raise AssertionError("a non-read token was allowed to list")
    try:
        TOOL.build_get_upload_url_request(read_auth)
    except TOOL.UploadError as exc:
        assert "read-only" in str(exc)
    else:
        raise AssertionError("read-only key requested an upload URL")
    try:
        TOOL.build_upload_request(read_auth, "part-0000.parquet", 3, hashlib.sha1(b"abc").hexdigest(), APPROVED, APPROVED, stream, APPROVED - 1)
    except TOOL.UploadError as exc:
        assert "account authorization token" in str(exc)
    else:
        raise AssertionError("account token was used for b2_upload_file")
    payload = authorization("read")
    missing = dict(payload)
    del missing["authorizationToken"]
    cases = (
        (missing, "missing"),
        (dict(payload, authorizationToken=""), "empty"),
        (dict(payload, authorizationToken="bad token"), "malformed"),
        (dict(payload, authorizationToken=5), "malformed"),
    )
    for mutant, words in cases:
        try:
            TOOL.validate_authorization(mutant, "read")
        except TOOL.UploadError as exc:
            assert words in str(exc)
            assert "bad token" not in str(exc)
        else:
            raise AssertionError("invalid authorization token was accepted")
    assert TOOL.require_token(PADDED_TOKEN, "upload authorization token") == PADDED_TOKEN
    assert TOOL.require_token(UNPADDED_TOKEN, "upload authorization token") == UNPADDED_TOKEN
    padded = upload_target(token=PADDED_TOKEN)
    assert_same_token(padded["authorizationToken"], PADDED_TOKEN)
    for bad in ("   ", "abc def", "abc\n", "abc\t", "abc+", "abc/", "abc-", "abc.def", "abc=def", "abc===", "=abc", "abc=x"):
        try:
            TOOL.require_token(bad, "upload authorization token")
        except TOOL.UploadError as exc:
            assert "malformed" in str(exc)
            assert bad not in str(exc)
        else:
            raise AssertionError("invalid token was accepted")


def test_upload_url_rejects_malformed_targets():
    accepted = upload_target()
    assert accepted["uploadUrl"] == UPLOAD_URL
    assert TOOL.validate_upload_url(UPLOAD_URL) == UPLOAD_URL
    assert TOOL.validate_upload_url(QUERY_UPLOAD_URL) == QUERY_UPLOAD_URL
    queried = upload_target(QUERY_UPLOAD_URL)
    assert queried["uploadUrl"] == QUERY_UPLOAD_URL
    assert accepted["bucketId"] == TOOL.BUCKET_ID
    bucket = TOOL.BUCKET_ID
    base = "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003"
    rejected = (
        "http://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://user:secret@pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        base + "?cvt=1",
        base + "#frag",
        "https://pod-000-1005-03.backblaze.com:80/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblazeb2.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://api001.backblazeb2.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/" + bucket,
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003/extra",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/other-bucket/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file/extra",
        "https://pod-000-1005-03.backblaze.com/b2api/v2/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblaze.com:443/b2api/v4/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblaze.com/b2api/v3/b2_upload_file/" + bucket + "/c001_v0001005_t0003",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?bucket=" + bucket + "&cvt=c001_v0001005_t0027",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&cvt=c001_v0001005_t0028&bucket=" + bucket,
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=" + bucket + "&extra=1",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=other-bucket",
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=bad&bucket=" + bucket,
        "https://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=&bucket=" + bucket,
        QUERY_UPLOAD_URL + "#frag",
        "https://user:secret@pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=" + bucket,
        "http://pod-000-1005-03.backblaze.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=" + bucket,
        "https://pod-000-1005-03.backblaze.com:443/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=" + bucket,
        "https://s3.us-east-005.backblazeb2.com/b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=" + bucket,
    )
    for url in rejected:
        try:
            TOOL.validate_upload_url(url)
        except TOOL.UploadError as exc:
            assert str(exc) == "upload URL was rejected"
        else:
            raise AssertionError("malformed upload URL was accepted")
    try:
        request = TOOL.build_get_upload_url_request(TOOL.session_upload_auth())
        TOOL.parse_upload_url_response(
            fixture({"bucketId": "other", "uploadUrl": UPLOAD_URL, "authorizationToken": UPLOAD_URL_TOKEN}, request, "b2_get_upload_url"),
            request,
        )
    except TOOL.UploadError as exc:
        assert "bucket" in str(exc)
    else:
        raise AssertionError("upload URL for another bucket was accepted")


def test_listing_pagination_follows_continuation_tokens():
    auth = TOOL.validate_authorization(authorization("read"), "read")

    def version(name, file_id, action="upload"):
        return {"fileName": TOOL.object_name(name), "fileId": file_id, "action": action}

    def page(files, nxt=None):
        if nxt is None:
            return {"files": files, "nextFileName": None, "nextFileId": None}
        return {"files": files, "nextFileName": nxt[0], "nextFileId": nxt[1]}

    token_1 = (TOOL.object_name("part-0000.parquet"), "id-1")
    token_2 = (TOOL.object_name("part-0001.parquet"), "id-2")
    first = page([version("part-0000.parquet", "id-1")], token_1)
    second = page([version("part-0001.parquet", "id-2")])
    found = TOOL.validate_listing([exchange(first, auth), exchange(second, auth, token_1)])
    assert [item["fileId"] for item in found] == ["id-1", "id-2"]
    middle = page([version("part-0001.parquet", "id-2")], token_2)
    third = page([version("part-0002.parquet", "id-3")])
    found = TOOL.validate_listing([
        exchange(first, auth),
        exchange(middle, auth, token_1),
        exchange(third, auth, token_2),
    ])
    assert [item["fileId"] for item in found] == ["id-1", "id-2", "id-3"]
    failures = (
        ([exchange(first, auth)], "incomplete"),
        ([exchange(first, auth), exchange(second, auth, ("other-name", "other-id"))], "did not match"),
        ([exchange(first, auth), exchange(page([version("part-0001.parquet", "id-2")], token_1), auth, token_1)], "repeated"),
        ([exchange(first, auth), exchange(page([version("part-0001.parquet", "id-2")], token_2), auth, token_1)], "incomplete"),
        ([exchange(page([version("part-0000.parquet", "id-1"), version("part-0001.parquet", "id-1")]), auth)], "duplicated"),
        ([exchange({"files": [version("part-0000.parquet", "id-1")], "nextFileName": "x", "nextFileId": None}, auth)], "malformed"),
        ([exchange(page([{"fileName": TOOL.object_name("part-0000.parquet"), "fileId": "id-1", "action": "copy"}]), auth)], "action"),
        ([exchange(page([{"fileName": "other", "fileId": "id-9", "action": "upload"}]), auth)], "prefix"),
    )
    for exchanges, text in failures:
        try:
            TOOL.validate_listing(exchanges)
        except TOOL.UploadError as exc:
            assert text in str(exc)
        else:
            raise AssertionError("invalid listing was accepted")
    two = page([
        version("part-0000.parquet", "id-1"),
        {"fileName": TOOL.object_name("part-0000.parquet"), "fileId": "id-9", "action": "hide"},
    ])
    found = TOOL.validate_listing([exchange(two, auth)])
    assert [item["fileId"] for item in found] == ["id-1", "id-9"]
    assert [item["action"] for item in found] == ["upload", "hide"]
    try:
        TOOL.finish_preflight([exchange(two, auth)])
    except TOOL.UploadError as exc:
        assert "already exists" in str(exc)
    else:
        raise AssertionError("a second version was ignored")
    empty = page([])
    assert TOOL.finish_preflight([exchange(empty, auth)]) == []
    try:
        TOOL.verify_versions(
            [exchange(empty, auth)],
            TOOL._require_session()["records"],
            {"part-0000.parquet": hashlib.sha1(b"abc").hexdigest()},
            APPROVED,
        )
    except TOOL.UploadError as exc:
        assert exc.args[0] == TOOL.EMPTY_VERIFICATION
    else:
        raise AssertionError("empty verification was accepted")
    assert TOOL.build_list_request(TOOL.session_read_auth())["body"]["prefix"] == TOOL.OBJECT_PREFIX


def test_upload_request_contract_and_disabled_transport():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    opened = TOOL.OpenedFile(body, 0x20, 1)
    seen = {}

    class Synthetic:
        def upload(self, request):
            assert "body" not in request
            assert request["method"] == "POST"
            assert request["url"] == UPLOAD_URL
            assert request["contentLength"] == len(body)
            assert request["headers"]["X-Bz-Content-Sha1"] == hashlib.sha1(body).hexdigest()
            assert request["headers"]["X-Bz-File-Retention-Mode"] == "compliance"
            assert request["stream"] is opened
            chunks = []
            while True:
                block = request["stream"].read(TOOL.CHUNK_BYTES)
                if not block:
                    break
                chunks.append(block)
            seen["bytes"] = b"".join(chunks)
            for value in request.values():
                assert not isinstance(value, (bytes, bytearray))
            return upload_payload("part-0000.parquet", body, "file-1")

    assert TOOL.upload_one(Synthetic(), upload_target(), ".", record, APPROVED, opener=lambda directory, name: opened, clock=at(APPROVED - 1)) == "file-1"
    assert seen["bytes"] == body
    assert opened.close_count == 1
    try:
        TOOL.Transport().upload({"operation": "b2_upload_file", "stream": opened, "contentLength": 3})
    except TOOL.UploadError as exc:
        assert "not authorized" in str(exc)
    else:
        raise AssertionError("disabled transport accepted a request")


def test_rehash_uses_one_stream_and_stops_on_mismatch():
    good = b"abc"
    changed = b"changed"
    stale = record_for("part-0000.parquet", good)
    opened = TOOL.OpenedFile(changed, 0x20, 1)
    calls = []

    class Guard:
        def upload(self, request):
            calls.append(request)

    try:
        TOOL.upload_one(Guard(), upload_target(), ".", stale, APPROVED, opener=lambda directory, name: opened, clock=at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "did not match" in str(exc)
    else:
        raise AssertionError("changed file was proposed for upload")
    assert calls == []
    assert opened.close_count == 1
    first = TOOL.OpenedFile(good, 0x20, 1)
    second = TOOL.OpenedFile(changed, 0x20, 1)
    third = TOOL.OpenedFile(b"later", 0x20, 1)
    streams = {"part-0000.parquet": first, "part-0001.parquet": second, "part-0002.parquet": third}
    order = []
    current = {"open": 0, "max": 0}

    def opener(directory, name):
        current["open"] += 1
        if current["open"] > current["max"]:
            current["max"] = current["open"]
        order.append(name)
        stream = streams[name]
        original = stream.close

        def close():
            original()
            current["open"] -= 1

        stream.close = close
        return stream

    records = TOOL._require_session()["records"]
    transport = Scripted([upload_payload("part-0000.parquet", good, "file-1")])
    try:
        TOOL.upload_all(transport, upload_target(), ".", records, APPROVED, opener, at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "not complete" in str(exc)
        assert "did not match" in str(exc.__cause__)
    else:
        raise AssertionError("upload continued after a changed part")
    assert order == ["part-0000.parquet", "part-0001.parquet"]
    assert len(transport.calls) == 1
    assert transport.calls[0]["stream"] is first
    assert current["max"] == 1
    assert current["open"] == 0
    assert first.close_count == 1
    assert second.close_count == 1
    assert third.close_count == 0


def test_upload_response_and_headers_are_strict():
    body = b"abc"
    digest = hashlib.sha1(body).hexdigest()
    headers = TOOL.build_upload_headers("part-0000.parquet", 3, digest, "compliance", APPROVED, APPROVED)
    mutants = []
    upper = dict(headers)
    upper["X-Bz-Content-Sha1"] = digest.upper()
    mutants.append(upper)
    governance = dict(headers)
    governance["X-Bz-File-Retention-Mode"] = "governance"
    mutants.append(governance)
    zero = dict(headers)
    zero["X-Bz-File-Retention-Retain-Until-Timestamp"] = "0"
    mutants.append(zero)
    length = dict(headers)
    length["Content-Length"] = "0"
    mutants.append(length)
    blank = dict(headers)
    blank["X-Bz-Content-Sha1"] = ""
    mutants.append(blank)
    for mutant in mutants:
        try:
            TOOL.require_upload_headers(mutant)
        except TOOL.UploadError:
            pass
        else:
            raise AssertionError("malformed upload header was accepted")
    record = record_for("part-0000.parquet", body)
    good = upload_payload("part-0000.parquet", body, "file-1")
    responses = (
        dict(good, action=None),
        dict(good, action="hide"),
        dict(good, contentLength=True),
        dict(good, contentLength="03"),
        dict(good, contentLength="-3"),
        dict(good, contentLength=4),
        dict(good, contentSha1=digest.upper()),
    )
    for response in responses:
        release_part("part-0000.parquet")
        transport = Scripted([response])
        try:
            TOOL.upload_one(
                transport, upload_target(), ".", record, APPROVED,
                opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
                clock=at(APPROVED - 1),
            )
        except TOOL.AmbiguousOutcome as exc:
            assert "no retry" in str(exc)
        else:
            raise AssertionError("malformed upload response was accepted")
        assert len(transport.calls) == 1


def test_endpoint_content_lengths_stay_distinct():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    digest = hashlib.sha1(body).hexdigest()
    transport = Scripted([upload_payload("part-0000.parquet", body, "file-1")])
    assert type(transport.responses[0]["contentLength"]) is str
    assert TOOL.upload_one(
        transport, upload_target(), ".", record, APPROVED,
        opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
        clock=at(APPROVED - 1),
    ) == "file-1"
    auth = TOOL.validate_authorization(authorization("read"), "read")
    page = {
        "files": [{
            "bucketId": TOOL.BUCKET_ID,
            "fileName": TOOL.object_name("part-0000.parquet"),
            "fileId": "file-1",
            "action": "upload",
            "contentLength": 3,
            "contentSha1": digest,
            "fileRetention": {"isClientAuthorizedToRead": True, "value": {"mode": "compliance", "retainUntilTimestamp": APPROVED}},
        }],
        "nextFileName": None,
        "nextFileId": None,
    }
    try:
        TOOL.verify_versions([exchange(page, auth)], TOOL._require_session()["records"], {"part-0000.parquet": digest}, APPROVED)
    except TOOL.UploadError as exc:
        assert "object names" in str(exc)
        assert "malformed" not in str(exc)
    else:
        raise AssertionError("integer content length was rejected as malformed")
    string_page = {"files": [dict(page["files"][0], contentLength="3")], "nextFileName": None, "nextFileId": None}
    try:
        TOOL.verify_versions([exchange(string_page, auth)], TOOL._require_session()["records"], {"part-0000.parquet": digest}, APPROVED)
    except TOOL.UploadError as exc:
        assert "object names" in str(exc)
        assert "malformed" not in str(exc)
    else:
        raise AssertionError("canonical string content length was rejected as malformed")
    for bad in (True, False, 3.0, -1, "", "03", "00", "-0", "3.0", "0x3", "+3", TOOL.MAX_CONTENT_LENGTH + 1):
        broken = {"files": [dict(page["files"][0], contentLength=bad)], "nextFileName": None, "nextFileId": None}
        try:
            TOOL.verify_versions([exchange(broken, auth)], TOOL._require_session()["records"], {"part-0000.parquet": digest}, APPROVED)
        except TOOL.UploadError as exc:
            assert "malformed" in str(exc)
        else:
            raise AssertionError("listing length was coerced")


def test_expired_retention_stops_before_the_request():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    calls = []

    class Guard:
        def upload(self, request):
            calls.append(request)

    opened = TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.upload_one(
            Guard(), upload_target(), ".", record, APPROVED,
            opener=lambda directory, name: opened, clock=at(APPROVED),
        )
    except TOOL.UploadError as exc:
        assert "not in the future" in str(exc)
    else:
        raise AssertionError("expired retention was sent")
    assert calls == []
    assert opened.close_count == 1
    later = TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.upload_one(
            Guard(), upload_target(), ".", record, APPROVED,
            opener=lambda directory, name: later, clock=at(APPROVED + 1),
        )
    except TOOL.UploadError as exc:
        assert "not in the future" in str(exc)
    else:
        raise AssertionError("elapsed retention was sent")
    assert calls == []
    stream = TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.build_upload_request(
            upload_target(), "part-0000.parquet", 3, hashlib.sha1(body).hexdigest(),
            APPROVED, APPROVED, stream, APPROVED,
        )
    except TOOL.UploadError as exc:
        assert "not in the future" in str(exc)
    else:
        raise AssertionError("expired request was constructed")
    request = TOOL.build_upload_request(
        upload_target(), "part-0000.parquet", 3, hashlib.sha1(body).hexdigest(),
        APPROVED, APPROVED, stream, APPROVED - 1,
    )
    assert request["headers"]["X-Bz-File-Retention-Retain-Until-Timestamp"] == str(APPROVED)
    missed = TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.upload_one(
            Guard(), upload_target(), ".", record, APPROVED,
            opener=lambda directory, name: missed,
        )
    except TOOL.UploadError as exc:
        assert "clock" in str(exc)
    else:
        raise AssertionError("missing clock was ignored")
    assert calls == []
    moments = [APPROVED - 1, APPROVED]

    def clock():
        return moments.pop(0)

    streams = {
        "part-0000.parquet": TOOL.OpenedFile(body, 0x20, 1),
        "part-0001.parquet": TOOL.OpenedFile(b"one", 0x20, 1),
    }
    transport = Scripted([upload_payload("part-0000.parquet", body, "file-1")])
    try:
        TOOL.upload_all(
            transport, upload_target(), ".",
            TOOL._require_session()["records"],
            APPROVED, lambda directory, name: streams[name], clock,
        )
    except TOOL.UploadError as exc:
        assert "not complete" in str(exc)
        assert "not in the future" in str(exc.__cause__)
    else:
        raise AssertionError("second part was sent after the timestamp expired")
    assert len(transport.calls) == 1
    assert TOOL.APPROVED_RETAIN_UNTIL_MS is None


def test_posix_open_fails_closed_without_required_flags():
    if os.name == "nt":
        try:
            TOOL._posix_file_flags()
        except TOOL.UploadError as exc:
            assert "special file" in str(exc)
        else:
            raise AssertionError("Windows reported POSIX no-follow and nonblocking flags")
        try:
            TOOL._posix_read(".", ".", "part-0000.parquet")
        except TOOL.UploadError as exc:
            assert "special file" in str(exc)
        else:
            raise AssertionError("POSIX open proceeded without the required flags")
    else:
        flags = TOOL._posix_file_flags()
        assert flags & os.O_NOFOLLOW
        assert flags & os.O_NONBLOCK


def test_content_length_accepts_integer_and_canonical_string():
    limit = TOOL.MAX_CONTENT_LENGTH
    for value, expected in ((0, 0), ("0", 0), (3, 3), ("3", 3), (limit, limit), (str(limit), limit)):
        assert TOOL.parse_content_length(value) == expected
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    integer = upload_payload("part-0000.parquet", body, "file-int")
    integer["contentLength"] = 3
    transport = Scripted([integer])
    assert TOOL.upload_one(
        transport, upload_target(), ".", record, APPROVED,
        opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
        clock=at(APPROVED - 1),
    ) == "file-int"
    auth = TOOL.validate_authorization(authorization("read"), "read")
    digest = hashlib.sha1(body).hexdigest()
    page = {
        "files": [{
            "bucketId": TOOL.BUCKET_ID,
            "fileName": TOOL.object_name("part-0000.parquet"),
            "fileId": "file-1",
            "action": "upload",
            "contentLength": "3",
            "contentSha1": digest,
            "fileRetention": {"isClientAuthorizedToRead": True, "value": {"mode": "compliance", "retainUntilTimestamp": APPROVED}},
        }],
        "nextFileName": None,
        "nextFileId": None,
    }
    try:
        TOOL.verify_versions([exchange(page, auth)], TOOL._require_session()["records"], {"part-0000.parquet": digest}, APPROVED)
    except TOOL.UploadError as exc:
        assert "object names" in str(exc)
    else:
        raise AssertionError("a one-part listing verified the session manifest")


def test_content_length_rejects_noncanonical_values():
    rejected = (
        True, False, 3.0, -1, -3.5, "", "00", "03", "-3", "-0", "3.0", "0x3",
        "1e2", "+3", " 3", "3 ", None, [], TOOL.MAX_CONTENT_LENGTH + 1,
        str(TOOL.MAX_CONTENT_LENGTH + 1), "9223372036854775808",
    )
    for value in rejected:
        try:
            TOOL.parse_content_length(value)
        except TOOL.UploadError as exc:
            assert "malformed" in str(exc)
        else:
            raise AssertionError("content length was accepted: " + repr(value))


def read_auth():
    return TOOL.validate_authorization(authorization("read"), "read")


def release_part(name):
    state = TOOL._RETRY.get(name)
    if not state or not state.get("needs_fresh"):
        return
    TOOL.begin_recovery_listing(name, authorization("read", token="synthetic_recovery_read_token"))
    request = TOOL.issue_recovery_request()
    assert_same_token(request["headers"]["Authorization"], "synthetic_recovery_read_token")
    page = {"files": [], "nextFileName": None, "nextFileId": None}
    TOOL.accept_recovery_response(request, fixture(page, request, "b2_list_file_versions"))
    assert TOOL.assess_recovery(name, APPROVED) == "absent"


def test_ambiguous_upload_does_not_send_a_second_request():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    good = upload_payload("part-0000.parquet", body, "file-1")
    mismatch = dict(good, fileName=TOOL.object_name("part-0001.parquet"))
    outcomes = (
        TimeoutError("timed out"),
        BrokenPipeError("broken pipe"),
        ConnectionResetError("reset"),
        urllib.error.URLError(TimeoutError("timed out")),
        urllib.error.URLError(ConnectionResetError("reset")),
        urllib.error.HTTPError(UPLOAD_URL, 401, "unauthorized", {}, None),
        urllib.error.HTTPError(UPLOAD_URL, 403, "forbidden", {}, None),
        urllib.error.HTTPError(UPLOAD_URL, 408, "timeout", {}, None),
        urllib.error.HTTPError(UPLOAD_URL, 429, "limited", {}, None),
        urllib.error.HTTPError(UPLOAD_URL, 500, "error", {}, None),
        urllib.error.HTTPError(UPLOAD_URL, 302, "found", {}, None),
        OSError(4, "interrupted"),
        TOOL.UploadError("adapter failed after the request was sent"),
        {"fileId": "", "contentLength": "3", "contentSha1": hashlib.sha1(body).hexdigest()},
        mismatch,
    )
    opener = lambda directory, name: TOOL.OpenedFile(body, 0x20, 1)
    for outcome in outcomes:
        release_part("part-0000.parquet")
        transport = Scripted([outcome, good])
        context = upload_target()
        try:
            TOOL.upload_one(transport, context, ".", record, APPROVED, opener, at(APPROVED - 1))
        except TOOL.AmbiguousOutcome as exc:
            assert "no retry" in str(exc)
            assert UPLOAD_URL not in str(exc)
            assert UPLOAD_URL_TOKEN not in str(exc)
        else:
            raise AssertionError("ambiguous upload was accepted")
        assert len(transport.calls) == 1
        try:
            TOOL.upload_one(transport, context, ".", record, APPROVED, opener, at(APPROVED - 1))
        except TOOL.AmbiguousOutcome as exc:
            assert "retired upload URL" in str(exc)
            assert "no retry" in str(exc)
        else:
            raise AssertionError("ambiguous upload was retried")
        fresh = Scripted([good])
        try:
            TOOL.upload_one(fresh, upload_target(), ".", record, APPROVED, opener, at(APPROVED - 1))
        except TOOL.AmbiguousOutcome as exc:
            assert "fresh listing" in str(exc)
            assert "no retry" in str(exc)
        else:
            raise AssertionError("a new upload URL bypassed the listing gate")
        assert fresh.calls == []
        assert len(transport.calls) == 1
        upload_auth = TOOL.session_upload_auth()
        try:
            TOOL.build_replacement_upload_url_request(upload_auth, "part-0000.parquet", APPROVED)
        except TOOL.AmbiguousOutcome as exc:
            assert "no retry" in str(exc)
        else:
            raise AssertionError("replacement URL was built without a listing")
        assert len(transport.calls) == 1


def empty_page(files=None, nxt=None):
    if nxt is None:
        return {"files": [] if files is None else files, "nextFileName": None, "nextFileId": None}
    return {"files": files, "nextFileName": nxt[0], "nextFileId": nxt[1]}


def start_recovery(name="part-0000.parquet"):
    TOOL.begin_recovery_listing(name, authorization("read", token="synthetic_recovery_read_token"))
    return TOOL.issue_recovery_request()


def test_replacement_requires_a_listing_started_after_ambiguity():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    context = upload_target()
    opener = lambda directory, name: TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.upload_one(Scripted([TimeoutError("timed out")]), context, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("timeout was accepted")
    assert context["retired"] is True
    assert context["uploadUrl"] is None
    assert context["authorizationToken"] is None
    try:
        TOOL.build_replacement_upload_url_request(TOOL.session_upload_auth(), "part-0000.parquet", APPROVED)
    except TOOL.AmbiguousOutcome as exc:
        assert "fresh listing" in str(exc)
        assert "no retry" in str(exc)
    else:
        raise AssertionError("pre-upload listing authorized a replacement")
    try:
        TOOL.permit_new_upload_url("part-0000.parquet", APPROVED)
    except TOOL.AmbiguousOutcome as exc:
        assert "fresh listing" in str(exc) or "stale" in str(exc)
    else:
        raise AssertionError("stale listing evidence authorized a replacement")
    stale_request = TOOL._require_session()["bound"][0]["request"]
    issued = start_recovery()
    try:
        TOOL.accept_recovery_response(stale_request, fixture(empty_page(), stale_request, "b2_list_file_versions"))
    except TOOL.UploadError as exc:
        assert "not bound" in str(exc)
    else:
        raise AssertionError("pre-upload listing was accepted as the recovery response")
    token = (TOOL.object_name("part-0002.parquet"), "id-2")
    page = empty_page([{"fileName": token[0], "fileId": "id-2", "action": "upload"}], token)
    TOOL.accept_recovery_response(issued, fixture(page, issued, "b2_list_file_versions"))
    try:
        TOOL.assess_recovery("part-0000.parquet", APPROVED)
    except TOOL.AmbiguousOutcome as exc:
        assert "completed" in str(exc)
    else:
        raise AssertionError("incomplete listing authorized a replacement")
    first = start_recovery()
    first_page = empty_page([{"fileName": token[0], "fileId": "id-2", "action": "upload"}], token)
    TOOL.accept_recovery_response(first, fixture(first_page, first, "b2_list_file_versions"))
    second = TOOL.issue_recovery_request()
    second_page = empty_page([{"fileName": token[0], "fileId": "id-3", "action": "upload"}], token)
    try:
        TOOL.accept_recovery_response(second, fixture(second_page, second, "b2_list_file_versions"))
    except TOOL.AmbiguousOutcome as exc:
        assert "repeated" in str(exc)
    else:
        raise AssertionError("repeated continuation authorized a replacement")
    blocked = Scripted([upload_payload("part-0000.parquet", body, "file-again")])
    try:
        TOOL.upload_one(blocked, context, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "retired upload URL" in str(exc)
    else:
        raise AssertionError("retired context was reused")
    assert blocked.calls == []
    issued = start_recovery()
    TOOL.accept_recovery_response(issued, fixture(empty_page(), issued, "b2_list_file_versions"))
    request = TOOL.build_replacement_upload_url_request(TOOL.session_upload_auth(), "part-0000.parquet", APPROVED)
    assert request["operation"] == "b2_get_upload_url"
    payload = {"bucketId": TOOL.BUCKET_ID, "uploadUrl": UPLOAD_URL, "authorizationToken": UPLOAD_URL_TOKEN}
    replacement = TOOL.parse_upload_url_response(fixture(payload, request, "b2_get_upload_url"), request)
    sent = Scripted([upload_payload("part-0000.parquet", body, "file-new")])
    assert TOOL.upload_one(sent, replacement, ".", record, APPROVED, opener, at(APPROVED - 1)) == "file-new"
    assert len(sent.calls) == 1
    assert replacement["uploadUrl"] == UPLOAD_URL
    assert UPLOAD_URL not in repr(replacement)
    assert UPLOAD_URL_TOKEN not in repr(replacement)


def test_secret_context_redacts_token_and_upload_url():
    context = upload_target(QUERY_UPLOAD_URL, UPLOAD_URL_TOKEN)
    text = repr(context)
    assert "authorizationToken" in text
    assert "uploadUrl" in text
    assert "<redacted>" in text
    assert UPLOAD_URL_TOKEN not in text
    assert QUERY_UPLOAD_URL not in text
    assert "cvt" not in text
    assert "pod-" not in text
    body = b"abc"
    opened = TOOL.OpenedFile(body, 0x20, 1)
    request = TOOL.build_upload_request(
        context, "part-0000.parquet", 3, hashlib.sha1(body).hexdigest(),
        APPROVED, APPROVED, opened, APPROVED - 1,
    )
    rendered = repr(request)
    assert UPLOAD_URL_TOKEN not in rendered
    assert "cvt" not in rendered
    assert QUERY_UPLOAD_URL not in rendered


def test_unicode_digits_are_rejected():
    arabic = "\u0663"
    superscript = "\u00b2"
    fullwidth = "\uff13"
    for value in (arabic, superscript, fullwidth, "٣", "²"):
        try:
            TOOL.parse_content_length(value)
        except TOOL.UploadError as exc:
            assert "malformed" in str(exc)
        else:
            raise AssertionError("unicode digits were accepted")
        try:
            TOOL._header_positive_int(value, "content length")
        except TOOL.UploadError as exc:
            assert "malformed" in str(exc)
        else:
            raise AssertionError("unicode header digits were accepted")
    assert TOOL.parse_content_length("0") == 0
    try:
        TOOL._header_positive_int("0", "content length")
    except TOOL.UploadError as exc:
        assert "malformed" in str(exc)
    else:
        raise AssertionError("zero header was accepted")


def test_part_change_after_hash_is_not_uploaded():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    opened = TOOL.OpenedFile(body, 0x20, 1)

    def tamper(stream):
        stream.revision += 1
        stream._data = b"changed"

    opened.on_seek = tamper
    transport = Scripted([upload_payload("part-0000.parquet", body, "file-1")])
    try:
        TOOL.upload_one(
            transport, upload_target(), ".", record, APPROVED,
            opener=lambda directory, name: opened,
            clock=at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "changed after it was hashed" in str(exc)
        assert not isinstance(exc, TOOL.AmbiguousOutcome)
    else:
        raise AssertionError("changed part was uploaded")
    assert transport.calls == []
    assert opened.close_count == 1


def test_listing_post_requires_json_content_type():
    auth = TOOL.session_read_auth()
    request = TOOL.build_list_request(auth)
    assert request["method"] == "POST"
    assert request["headers"]["Content-Type"] == "application/json"
    page = {"files": [], "nextFileName": None, "nextFileId": None}
    assert TOOL.validate_listing([{"request": request, "response": page}]) == []
    missing = TOOL.build_list_request(auth)
    del missing["headers"]["Content-Type"]
    wrong = TOOL.build_list_request(auth)
    wrong["headers"]["Content-Type"] = "text/plain"
    for broken in (missing, wrong):
        try:
            TOOL.validate_listing([{"request": broken, "response": page}])
        except TOOL.UploadError as exc:
            assert "content type" in str(exc)
        else:
            raise AssertionError("listing content type was not required")


def test_redirect_handler_retires_the_upload_url():
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    try:
        TOOL.RejectRedirectHandler().redirect_request(None, None, 302, "found", {}, "https://evil.example/redirect")
    except TOOL.AmbiguousOutcome as exc:
        assert "redirect was rejected" in str(exc)
        assert "no retry" in str(exc)
        assert "evil.example" not in str(exc)
    else:
        raise AssertionError("redirect handler followed a redirect")
    context = upload_target()
    transport = Scripted([TOOL.AmbiguousOutcome("redirect was rejected; no retry")])
    try:
        TOOL.upload_one(
            transport, context, ".", record, APPROVED,
            opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
            clock=at(APPROVED - 1),
        )
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("redirect was retried")
    assert len(transport.calls) == 1
    assert context["retired"] is True
    assert context["uploadUrl"] is None
    assert context["authorizationToken"] is None
    again = Scripted([upload_payload("part-0000.parquet", body, "file-2")])
    try:
        TOOL.upload_one(
            again, context, ".", record, APPROVED,
            opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
            clock=at(APPROVED - 1),
        )
    except TOOL.AmbiguousOutcome as exc:
        assert "retired upload URL" in str(exc)
    else:
        raise AssertionError("retired upload URL was reused")
    assert again.calls == []
    fresh = Scripted([upload_payload("part-0000.parquet", body, "file-3")])
    try:
        TOOL.upload_one(
            fresh, upload_target(), ".", record, APPROVED,
            opener=lambda directory, name: TOOL.OpenedFile(body, 0x20, 1),
            clock=at(APPROVED - 1),
        )
    except TOOL.AmbiguousOutcome as exc:
        assert "fresh listing" in str(exc)
    else:
        raise AssertionError("ambiguous redirect allowed another upload")
    assert fresh.calls == []


def test_workflow_rejects_fabricated_contexts_and_early_upload():
    TOOL.clear_workflow()
    try:
        TOOL.build_get_upload_url_request(TOOL.validate_authorization(authorization("upload"), "upload"))
    except TOOL.UploadError as exc:
        assert "workflow gates" in str(exc)
    else:
        raise AssertionError("upload URL was issued before preflight")
    try:
        upload_target()
    except TOOL.UploadError as exc:
        assert "workflow gates" in str(exc)
    else:
        raise AssertionError("upload URL response was accepted before preflight")
    transport = Scripted([upload_payload("part-0000.parquet", b"abc", "file-1")])
    try:
        TOOL.upload_one(
            transport, TOOL.SecretContext({"tokenKind": "upload", "authorizationToken": UPLOAD_URL_TOKEN, "uploadUrl": UPLOAD_URL}),
            ".", record_for("part-0000.parquet", b"abc"), APPROVED,
            opener=lambda directory, name: TOOL.OpenedFile(b"abc", 0x20, 1),
            clock=at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "workflow gates" in str(exc) or "not issued" in str(exc)
    else:
        raise AssertionError("upload started before the workflow gates")
    assert transport.calls == []
    arm_workflow()
    try:
        TOOL.build_list_request({"role": "read", "tokenKind": "account", "authorizationToken": READ_TOKEN})
    except TOOL.UploadError as exc:
        assert "not issued" in str(exc)
    else:
        raise AssertionError("fabricated authorization was accepted")
    issued = TOOL.validate_authorization(authorization("read"), "read")
    issued["capabilities"] = ["listFiles"]
    try:
        TOOL.build_list_request(issued)
    except TOOL.UploadError as exc:
        assert "capabilities" in str(exc)
    else:
        raise AssertionError("changed capabilities were accepted")
    scoped = TOOL.validate_authorization(authorization("read"), "read")
    scoped["bucketId"] = "other-bucket"
    try:
        TOOL.build_list_request(scoped)
    except TOOL.UploadError as exc:
        assert "bucket" in str(exc)
    else:
        raise AssertionError("changed bucket scope was accepted")
    other = TOOL.validate_authorization(authorization("upload", account="other-account"), "upload")
    try:
        TOOL.same_account(TOOL._require_session()["read"], other)
    except TOOL.UploadError as exc:
        assert "account" in str(exc)
    else:
        raise AssertionError("different account ids were accepted")
    try:
        TOOL.build_get_upload_url_request(other)
    except TOOL.UploadError as exc:
        assert "workflow key" in str(exc)
    else:
        raise AssertionError("a different upload key obtained an upload URL")
    stale = upload_target()
    stale["processId"] = "previous-process"
    try:
        TOOL.upload_one(
            Scripted([upload_payload("part-0000.parquet", b"abc", "file-9")]),
            stale, ".", record_for("part-0000.parquet", b"abc"), APPROVED,
            opener=lambda directory, name: TOOL.OpenedFile(b"abc", 0x20, 1),
            clock=at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "modified" in str(exc)
    else:
        raise AssertionError("stale upload URL was accepted")
    request = TOOL.build_list_request(TOOL.session_read_auth())
    request["processId"] = "previous-process"
    try:
        TOOL.validate_listing([{"request": request, "response": {"files": [], "nextFileName": None, "nextFileId": None}}])
    except TOOL.UploadError as exc:
        assert "this process" in str(exc)
    else:
        raise AssertionError("stale listing was accepted")
    try:
        TOOL.Transport().upload({"operation": "b2_upload_file"})
    except TOOL.UploadError as exc:
        assert exc.args[0] == "live upload is not authorized"
    else:
        raise AssertionError("live upload was enabled")
    assert TOOL.execute(["--live", "--bucket", "AssetScore"]) == 2


def test_bound_recovery_and_failure_classes():
    assert "OUTSTANDING" in TOOL.remote_sha256_status()
    assert "readFiles" in TOOL.remote_sha256_status()
    assert TOOL.APPROVED_RETAIN_UNTIL_MS is None

    class Probe:
        def read(self, size):
            raise AssertionError("transport read the stream")

        def seek(self, offset):
            raise AssertionError("transport seeked the stream")

    try:
        TOOL.Transport().upload({"stream": Probe(), "operation": "b2_upload_file"})
    except TOOL.UploadError as exc:
        assert exc.args[0] == "live upload is not authorized"
    else:
        raise AssertionError("live transport was enabled")
    copied = TOOL.SecretContext(dict(TOOL.session_read_auth()))
    try:
        TOOL.build_list_request(copied)
    except TOOL.UploadError as exc:
        assert "not bound" in str(exc)
    else:
        raise AssertionError("copied authorization was accepted")
    records = TOOL._require_session()["records"]
    for mutant in (list(reversed(records)), records[:-1], list(records) + [dict(records[0])]):
        try:
            TOOL.require_session_records(mutant)
        except TOOL.UploadError as exc:
            assert "session manifest" in str(exc)
        else:
            raise AssertionError("a record list bypassed the session manifest")
    live = TOOL.build_get_upload_url_request(TOOL.session_upload_auth())
    try:
        TOOL.parse_upload_url_response(
            {"bucketId": TOOL.BUCKET_ID, "uploadUrl": UPLOAD_URL, "authorizationToken": UPLOAD_URL_TOKEN},
            TOOL.ApiRequest({"operation": "b2_get_upload_url"}),
        )
    except TOOL.UploadError as exc:
        assert "not bound" in str(exc)
        assert UPLOAD_URL not in str(exc)
    else:
        raise AssertionError("fabricated upload URL response was accepted")
    context = TOOL.parse_upload_url_response(fixture({
        "bucketId": TOOL.BUCKET_ID,
        "uploadUrl": UPLOAD_URL,
        "authorizationToken": UPLOAD_URL_TOKEN,
    }, live, "b2_get_upload_url"), live)
    body = b"abc"
    record = record_for("part-0000.parquet", body)
    opener = lambda directory, name: TOOL.OpenedFile(body, 0x20, 1)
    try:
        TOOL.upload_one(TOOL.Transport(), context, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert exc.args[0] == "live upload is not authorized"
        assert not isinstance(exc, TOOL.AmbiguousOutcome)
    else:
        raise AssertionError("disabled transport started an upload")
    assert context.get("retired") is not True

    class Body:
        def close(self):
            raise RuntimeError("close failed")

        def read(self):
            raise AssertionError("error body was read")

    try:
        TOOL.upload_one(
            Scripted([urllib.error.HTTPError(UPLOAD_URL, 503, "unavailable", {}, Body())]),
            context, ".", record, APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
        assert UPLOAD_URL not in str(exc)
        assert UPLOAD_URL_TOKEN not in str(exc)
    else:
        raise AssertionError("close failure bypassed retirement")
    assert context["retired"] is True
    assert context["authorizationToken"] is None
    TOOL.clear_workflow()
    TOOL._RETRY.clear()
    arm_workflow()
    context = upload_target()
    try:
        TOOL.upload_one(Scripted([TOOL.UploadError("sent")]), context, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("transport UploadError was treated as definite")
    assert context["retired"] is True

    def recover(page):
        issued = start_recovery()
        TOOL.accept_recovery_response(issued, fixture(page, issued, "b2_list_file_versions"))
        return TOOL.assess_recovery("part-0000.parquet", APPROVED)

    assert recover(empty_page()) == "absent"
    context = upload_target()
    try:
        TOOL.upload_one(Scripted([TimeoutError("timed out")]), context, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.AmbiguousOutcome:
        pass
    else:
        raise AssertionError("timeout did not block the part")
    name = TOOL.object_name("part-0000.parquet")
    sha1 = hashlib.sha1(body).hexdigest()
    good_version = {
        "bucketId": TOOL.BUCKET_ID,
        "fileName": name,
        "fileId": "file-match",
        "action": "upload",
        "contentLength": 3,
        "contentSha1": sha1,
        "fileRetention": {
            "isClientAuthorizedToRead": True,
            "value": {"mode": "compliance", "retainUntilTimestamp": APPROVED},
        },
    }
    for page in (
        empty_page([good_version, dict(good_version, fileId="file-2")]),
        empty_page([dict(good_version, action="hide", fileId="file-hide")]),
        empty_page([{"fileName": name, "action": "folder"}]),
        empty_page([dict(good_version, contentSha1="0" * 40, fileId="file-bad")]),
    ):
        try:
            recover(page)
        except TOOL.UploadError as exc:
            assert "unexpected" in str(exc)
            assert not isinstance(exc, TOOL.AmbiguousOutcome)
        else:
            raise AssertionError("unsafe recovery listing was accepted")
        assert TOOL._RETRY["part-0000.parquet"]["needs_fresh"] is True
    assert recover(empty_page([dict(good_version)])) == "present"
    try:
        TOOL.upload_one(
            Scripted([upload_payload("part-0000.parquet", body, "again")]),
            upload_target(), ".", record, APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "already uploaded" in str(exc)
    else:
        raise AssertionError("matching version was uploaded again")
    saved = upload_target()
    TOOL.clear_workflow()
    TOOL._RETRY.clear()
    arm_workflow()
    try:
        TOOL.upload_one(
            Scripted([upload_payload("part-0000.parquet", body, "stale")]),
            saved, ".", record, APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "stale" in str(exc) or "not issued" in str(exc)
    else:
        raise AssertionError("restart reused an upload URL")
    try:
        TOOL.assess_recovery("part-0000.parquet", APPROVED)
    except TOOL.AmbiguousOutcome as exc:
        assert "no retry" in str(exc)
    else:
        raise AssertionError("restart reused recovery state")
    TOOL.clear_workflow()
    TOOL.open_upload_session(manifest(), authorization("read"))
    request = TOOL.issue_preflight_request()
    try:
        TOOL.complete_bound_preflight()
    except TOOL.UploadError as exc:
        assert "incomplete" in str(exc)
    else:
        raise AssertionError("missing response completed preflight")
    try:
        TOOL.accept_preflight_response(
            TOOL.ApiRequest(dict(request)),
            fixture(empty_page(), request, "b2_list_file_versions"),
        )
    except TOOL.UploadError as exc:
        assert "not bound" in str(exc)
    else:
        raise AssertionError("substituted listing request was accepted")
    TOOL.accept_preflight_response(request, fixture(empty_page([good_version]), request, "b2_list_file_versions"))
    try:
        TOOL.complete_bound_preflight()
    except TOOL.UploadError as exc:
        assert "already exists" in str(exc)
    else:
        raise AssertionError("preflight version was ignored")
    try:
        TOOL.bind_upload_authorization(authorization("upload"))
    except TOOL.UploadError as exc:
        assert "workflow gates" in str(exc)
    else:
        raise AssertionError("upload key was bound before an empty preflight")
    try:
        TOOL.build_get_upload_url_request(TOOL.validate_authorization(authorization("upload"), "upload"))
    except TOOL.UploadError as exc:
        assert "workflow gates" in str(exc)
    else:
        raise AssertionError("upload URL was issued before an empty preflight")


def test_revision_three_namespace_binding_and_provenance():
    opened = {"count": 0}

    def opener(directory, name):
        opened["count"] += 1
        return TOOL.OpenedFile(b"abc" if name == "part-0000.parquet" else b"one", 0x20, 1)

    transport = Scripted([upload_payload("part-0001.parquet", b"one", "file-late")])
    try:
        TOOL.upload_one(
            transport, upload_target(), ".", record_for("part-0001.parquet", b"one"),
            APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "part order" in str(exc)
    else:
        raise AssertionError("a later part uploaded before an earlier part")
    assert transport.calls == []
    assert opened["count"] == 0
    context = upload_target()
    for key, value in (
        ("uploadUrl", "https://evil.example/upload"),
        ("authorizationToken", "mutated_token_value"),
        ("bucketId", "other-bucket"),
        ("processId", "other-process"),
        ("sessionId", "other-session"),
        ("issuanceId", "other-issuance"),
    ):
        opened["count"] = 0
        target = upload_target()
        target[key] = value
        sent = Scripted([upload_payload("part-0000.parquet", b"abc", "file-m")])
        try:
            TOOL.upload_one(
                sent, target, ".", record_for("part-0000.parquet", b"abc"),
                APPROVED, opener, at(APPROVED - 1),
            )
        except TOOL.UploadError as exc:
            assert "modified" in str(exc)
            assert "evil.example" not in str(exc)
            assert "mutated_token_value" not in str(exc)
            assert UPLOAD_URL not in str(exc)
        else:
            raise AssertionError("mutated upload context was accepted")
        assert sent.calls == []
        assert opened["count"] == 0
    assert UPLOAD_URL not in repr(context)
    assert UPLOAD_URL_TOKEN not in repr(context)
    TOOL.clear_workflow()
    TOOL.open_upload_session(manifest(), authorization("read"))
    request = TOOL.issue_preflight_request()
    page = {"files": [], "nextFileName": None, "nextFileId": None}
    try:
        TOOL.accept_preflight_response(request, page)
    except TOOL.UploadError as exc:
        assert "caller dictionary" in str(exc)
    else:
        raise AssertionError("a caller dictionary completed preflight")
    try:
        TOOL.accept_preflight_response(request, fixture(page, request, "b2_get_upload_url"))
    except TOOL.UploadError as exc:
        assert "not bound" in str(exc)
    else:
        raise AssertionError("a response from another operation was accepted")
    try:
        TOOL.LiveTransportResponse(object(), page, request)
    except TOOL.UploadError as exc:
        assert "minted" in str(exc)
    else:
        raise AssertionError("a caller minted a live response")
    try:
        TOOL.accept_live_transport_response(fixture(page, request, "b2_list_file_versions"))
    except TOOL.UploadError as exc:
        assert exc.args[0] == "live transport is not authorized"
    else:
        raise AssertionError("a synthetic fixture satisfied the live gate")
    listed = TOOL.build_list_request(TOOL.session_read_auth())
    listed["headers"]["X-Extra"] = "1"
    try:
        TOOL.validate_listing([{"request": listed, "response": page}])
    except TOOL.UploadError as exc:
        assert "headers" in str(exc)
    else:
        raise AssertionError("an unexpected listing header was ignored")
    body_request = TOOL.build_list_request(TOOL.session_read_auth())
    body_request["body"]["extra"] = True
    try:
        TOOL.validate_listing([{"request": body_request, "response": page}])
    except TOOL.UploadError as exc:
        assert "body" in str(exc)
    else:
        raise AssertionError("an unexpected listing body field was ignored")
    TOOL.clear_workflow()
    TOOL._RETRY.clear()
    arm_workflow()
    record = record_for("part-0000.parquet", b"abc")
    try:
        TOOL.upload_one(
            Scripted([TimeoutError("timed out")]), upload_target(), ".", record,
            APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.AmbiguousOutcome:
        pass
    else:
        raise AssertionError("timeout did not retire the upload")
    issued = start_recovery()
    records = TOOL._require_session()["records"]
    files = []
    for index, item in enumerate(records):
        files.append({
            "bucketId": TOOL.BUCKET_ID,
            "fileName": TOOL.object_name(item["filename"]),
            "fileId": "id-" + str(index),
            "action": "upload",
            "contentLength": item["bytes"],
            "contentSha1": "ab" * 20,
        })
    files.append({
        "bucketId": TOOL.BUCKET_ID,
        "fileName": TOOL.OBJECT_PREFIX + "extra.bin",
        "fileId": "id-extra",
        "action": "upload",
        "contentLength": 1,
        "contentSha1": "cd" * 20,
    })
    TOOL.accept_recovery_response(issued, fixture(empty_page(files), issued, "b2_list_file_versions"))
    try:
        TOOL.assess_recovery("part-0000.parquet", APPROVED)
    except TOOL.UploadError as exc:
        assert "archive namespace" in str(exc)
    else:
        raise AssertionError("an unexpected object name was accepted during recovery")
    assert TOOL._RETRY["part-0000.parquet"]["needs_fresh"] is True
    issued = start_recovery()
    TOOL.accept_recovery_response(issued, fixture(empty_page(), issued, "b2_list_file_versions"))
    replacement_request = TOOL.build_replacement_upload_url_request(
        TOOL.session_upload_auth(), "part-0000.parquet", APPROVED,
    )
    bound = TOOL.parse_upload_url_response(
        fixture({
            "bucketId": TOOL.BUCKET_ID,
            "uploadUrl": UPLOAD_URL,
            "authorizationToken": UPLOAD_URL_TOKEN,
        }, replacement_request, "b2_get_upload_url"),
        replacement_request,
    )
    opened["count"] = 0
    cross = Scripted([upload_payload("part-0001.parquet", b"one", "file-cross")])
    try:
        TOOL.upload_one(
            cross, bound, ".", record_for("part-0001.parquet", b"one"),
            APPROVED, opener, at(APPROVED - 1),
        )
    except TOOL.UploadError as exc:
        assert "not authorized for this part" in str(exc)
    else:
        raise AssertionError("a part-0000 replacement URL uploaded part-0001")
    assert cross.calls == []
    assert opened["count"] == 0
    TOOL._RETRY["part-0000.parquet"]["epoch"] = bound._issued["recoveryEpoch"] + 1
    stale_epoch = Scripted([upload_payload("part-0000.parquet", b"abc", "file-epoch")])
    try:
        TOOL.upload_one(stale_epoch, bound, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "stale recovery epoch" in str(exc)
    else:
        raise AssertionError("a stale recovery epoch was accepted")
    assert stale_epoch.calls == []
    saved = upload_target()
    TOOL.clear_workflow()
    TOOL._RETRY.clear()
    arm_workflow()
    reset = Scripted([upload_payload("part-0000.parquet", b"abc", "file-reset")])
    try:
        TOOL.upload_one(reset, saved, ".", record, APPROVED, opener, at(APPROVED - 1))
    except TOOL.UploadError as exc:
        assert "stale" in str(exc) or "not issued" in str(exc)
    else:
        raise AssertionError("a session reset reused an upload URL")
    assert reset.calls == []
    assert opened["count"] == 0
    TOOL.bind_local_measurement("part-0000.parquet", TOOL.hash_bytes(b"abc"))
    session_records = TOOL._require_session()["records"]
    try:
        TOOL.verify_versions([exchange(empty_page(), None)], list(reversed(session_records)), None, APPROVED)
    except TOOL.UploadError as exc:
        assert "session manifest" in str(exc)
    else:
        raise AssertionError("reordered records were verified")
    altered = [dict(item) for item in session_records]
    altered[0] = dict(altered[0], bytes=altered[0]["bytes"] + 1)
    try:
        TOOL.verify_versions([exchange(empty_page(), None)], altered, {"part-0000.parquet": "ab" * 20}, APPROVED)
    except TOOL.UploadError as exc:
        assert "session manifest" in str(exc)
    else:
        raise AssertionError("altered sizes were verified")
    listing = []
    for index, item in enumerate(session_records):
        digest = TOOL._require_session()["known_sha1"].get(item["filename"], "ab" * 20)
        listing.append({
            "bucketId": TOOL.BUCKET_ID,
            "fileName": TOOL.object_name(item["filename"]),
            "fileId": "v-" + str(index),
            "action": "upload",
            "contentLength": item["bytes"],
            "contentSha1": "cd" * 20 if item["filename"] == "part-0000.parquet" else digest,
            "fileRetention": {
                "isClientAuthorizedToRead": True,
                "value": {"mode": "compliance", "retainUntilTimestamp": APPROVED},
            },
        })
    try:
        TOOL.verify_versions(
            [exchange(empty_page(listing), None)],
            session_records,
            {"part-0000.parquet": "zz" * 20},
            APPROVED,
        )
    except TOOL.UploadError as exc:
        assert "SHA-1" in str(exc)
        assert "zz" not in str(exc)
    else:
        raise AssertionError("a caller SHA-1 map overrode the bound measurement")


def test_normal_file_hash_matches_bytes():
    with TemporaryDirectory() as folder:
        path = Path(folder) / "part-0000.parquet"
        path.write_bytes(b"abc")
        size, sha256, sha1 = TOOL.measure_part(folder, "part-0000.parquet")
        assert (size, sha256, sha1) == TOOL.hash_bytes(b"abc")


TESTS = [
    test_manifest_validation_accepts_exact_archive,
    test_manifest_rejects_missing_duplicate_reordered_and_unexpected_names,
    test_wrong_size_and_sha256_rejected,
    test_reparse_point_is_not_hashed,
    test_real_file_symlink_rejected_or_skipped,
    test_missing_retention_policy_fails_closed,
    test_governance_and_bad_timestamp_rejected,
    test_missing_retention_headers_rejected,
    test_existing_object_stops_before_upload,
    test_http_error_redirect_and_timeout,
    test_malformed_upload_response_is_ambiguous,
    test_partial_failure_stops_and_does_not_hide,
    test_verification_rejects_missing_retention_and_pagination_errors,
    test_transport_uses_verified_tls_and_import_does_not_connect,
    test_authorization_allowlists_and_key_separation,
    test_preflight_prefix_pagination_and_incomplete_listing,
    test_file_gate_and_final_path,
    test_hash_stream_keeps_one_chunk,
    test_execute_refuses_even_with_arguments,
    test_authorize_endpoint_is_exact_and_api_url_stays_separate,
    test_authorization_tokens_are_required_and_separated,
    test_upload_url_rejects_malformed_targets,
    test_listing_pagination_follows_continuation_tokens,
    test_upload_request_contract_and_disabled_transport,
    test_rehash_uses_one_stream_and_stops_on_mismatch,
    test_upload_response_and_headers_are_strict,
    test_endpoint_content_lengths_stay_distinct,
    test_expired_retention_stops_before_the_request,
    test_posix_open_fails_closed_without_required_flags,
    test_content_length_accepts_integer_and_canonical_string,
    test_content_length_rejects_noncanonical_values,
    test_ambiguous_upload_does_not_send_a_second_request,
    test_replacement_requires_a_listing_started_after_ambiguity,
    test_secret_context_redacts_token_and_upload_url,
    test_unicode_digits_are_rejected,
    test_part_change_after_hash_is_not_uploaded,
    test_listing_post_requires_json_content_type,
    test_redirect_handler_retires_the_upload_url,
    test_workflow_rejects_fabricated_contexts_and_early_upload,
    test_bound_recovery_and_failure_classes,
    test_revision_three_namespace_binding_and_provenance,
    test_normal_file_hash_matches_bytes,
]


def arm_workflow():
    TOOL.open_upload_session(manifest(), authorization("read"))
    request = TOOL.issue_preflight_request()
    page = {"files": [], "nextFileName": None, "nextFileId": None}
    TOOL.accept_preflight_response(request, fixture(page, request, "b2_list_file_versions"))
    TOOL.complete_bound_preflight()
    return TOOL.bind_upload_authorization(authorization("upload"))


def main():
    passed = failed = skipped = 0
    for test in TESTS:
        TOOL._RETRY.clear()
        TOOL.clear_workflow()
        arm_workflow()
        try:
            test()
        except SkipTest as exc:
            skipped += 1
            print("SKIP " + test.__name__ + ": " + str(exc))
        except Exception as exc:
            failed += 1
            print("FAIL " + test.__name__ + ": " + type(exc).__name__ + ": " + str(exc))
        else:
            passed += 1
            print("PASS " + test.__name__)
    print(str(passed) + " passed, " + str(failed) + " failed, " + str(skipped) + " skipped, " + str(len(TESTS)) + " total")
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
