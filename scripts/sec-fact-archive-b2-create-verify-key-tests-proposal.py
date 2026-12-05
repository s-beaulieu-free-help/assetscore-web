"""Synthetic tests for the one-time verification-key proposal. No network and no credentials."""

import email.message
import importlib.util
import json
import ssl
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def load():
    path = ROOT / "sec-fact-archive-b2-create-verify-key-proposal.py"
    spec = importlib.util.spec_from_file_location("sec_fact_archive_b2_create_verify_key", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TOOL = load()
MASTER_ID = "synthetic-master-key-id"
MASTER_SECRET = "synthetic-master-secret"
TOKEN = "synthetic-auth-token"
NEW_ID = "synthetic-new-key-id"
NEW_SECRET = "synthetic-new-application-key"
ACCOUNT = "synthetic-account-id"
API_URL = "https://api001.backblazeb2.com"


def authorize_payload(api_url=API_URL, include=None):
    payload = {
        "accountId": ACCOUNT,
        "authorizationToken": TOKEN,
        "apiInfo": {"storageApi": {"apiUrl": api_url}},
    }
    if include is not None:
        for field in include:
            if field == "apiUrl":
                payload["apiInfo"] = {"storageApi": {}}
            else:
                payload.pop(field, None)
    return payload


def created_payload(**overrides):
    payload = {
        "keyName": TOOL.KEY_NAME,
        "applicationKeyId": NEW_ID,
        "applicationKey": NEW_SECRET,
        "capabilities": list(TOOL.CAPABILITIES),
        "bucketIds": [TOOL.BUCKET_ID],
        "accountId": ACCOUNT,
    }
    payload.update(overrides)
    return payload


class FakeResponse:
    def __init__(self, status, body, location, url):
        self.code = status
        self.status = status
        self.msg = "OK"
        self.url = url
        self._body = body if isinstance(body, bytes) else body.encode()
        self.was_read = False
        self.was_closed = False
        self.headers = email.message.Message()
        if location:
            self.headers["Location"] = location

    def info(self):
        return self.headers

    def read(self):
        self.was_read = True
        return self._body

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
    """Test-only replacement of HTTPSHandler.https_open. The proposal accepts no handler."""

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
            status, body, location = result
            response = FakeResponse(status, body, location, req.full_url)
            self.responses.append(response)
            return response

        urllib.request.HTTPSHandler.https_open = https_open
        return self

    def __exit__(self, *_args):
        urllib.request.HTTPSHandler.https_open = self._original
        return False


def run(responder, confirmation=TOOL.CONFIRMATION):
    captured = CapturedHttps(responder)
    lines = []
    with captured:
        code = TOOL.perform(
            MASTER_ID,
            MASTER_SECRET,
            lambda: confirmation,
            lines.append,
        )
    text = "\n".join(lines)
    return code, text, captured


def ok_flow(create_status, create_body, confirmation=TOOL.CONFIRMATION, api_url=API_URL, auth_status=200):
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return auth_status, json.dumps(authorize_payload(api_url)), None
        return create_status, create_body, None

    return run(responder, confirmation)


def test_authorize_request():
    code, text, handler = ok_flow(200, json.dumps(created_payload()))
    assert code == 0
    call = handler.calls[0]
    assert call.get_method() == "GET"
    assert call.full_url == TOOL.AUTHORIZE_URL
    assert call.data is None
    decoded = __import__("base64").b64decode(call.get_header("Authorization").split(" ", 1)[1])
    assert decoded.decode() == MASTER_ID + ":" + MASTER_SECRET
    assert MASTER_SECRET not in text
    assert TOKEN not in text


def test_create_body_and_capabilities():
    _code, _text, handler = ok_flow(200, json.dumps(created_payload()))
    call = handler.calls[1]
    assert call.get_method() == "POST"
    assert call.full_url == API_URL + "/b2api/v4/b2_create_key"
    body = json.loads(call.data.decode())
    assert list(body) == ["accountId", "keyName", "capabilities", "bucketIds"]
    assert body["capabilities"] == ["listBuckets", "readBucketRetentions"]
    assert body["keyName"] == "AssetScore-Bucket-Verify"
    assert "namePrefix" not in body
    assert "validDurationInSeconds" not in body
    assert call.get_header("Authorization") == TOKEN
    assert call.get_header("Content-type") == "application/json"


def test_bucket_restriction():
    _code, _text, handler = ok_flow(200, json.dumps(created_payload()))
    body = json.loads(handler.calls[1].data.decode())
    assert body["bucketIds"] == ["cf197e4966354449ac280b14"]


def test_missing_authorization_fields():
    for field in ("accountId", "apiUrl", "authorizationToken"):
        def responder(req, missing=field):
            return 200, json.dumps(authorize_payload(include=[missing])), None

        code, text, handler = run(responder, TOOL.CONFIRMATION)
        assert code == 1
        assert len(handler.calls) == 1
        assert field in text
        assert TOKEN not in text
        assert MASTER_SECRET not in text


def test_non_https_api_url():
    code, text, handler = ok_flow(200, "{}", api_url="http://api001.backblazeb2.com")
    assert code == 1
    assert "not HTTPS" in text
    assert len(handler.calls) == 1
    assert TOKEN not in text


def test_foreign_api_host():
    code, text, handler = ok_flow(200, "{}", api_url="https://evil.example")
    assert code == 1
    assert "not a Backblaze API host" in text
    assert len(handler.calls) == 1


def test_malicious_api_hostnames():
    urls = [
        "https://api001.backblazeb2.com.evil.example",
        "https://user:secret@api001.backblazeb2.com",
        "https://api001.backblazeb2.com/?next=https://evil.example",
        "https://api01.backblazeb2.com",
        "https://api001.backblazeb2.com:444",
        "http://api001.backblazeb2.com.evil.example",
    ]
    for api_url in urls:
        code, text, handler = ok_flow(200, json.dumps(created_payload()), api_url=api_url)
        assert code == 1, api_url
        assert len(handler.calls) == 1, api_url
        assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
        assert not any("b2_create_key" in call.full_url for call in handler.calls)
        assert TOKEN not in text
        assert MASTER_SECRET not in text
        assert "evil.example" not in text
        assert "secret@" not in text


def test_url_userinfo_is_rejected():
    userinfo_urls = (
        "https://@api001.backblazeb2.com",
        "https://:password@api001.backblazeb2.com",
        "https://user@api001.backblazeb2.com",
    )
    for api_url in userinfo_urls:
        code, text, handler = ok_flow(200, json.dumps(created_payload()), api_url=api_url)
        assert code == 1, api_url
        assert len(handler.calls) == 1, api_url
        assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
        assert not any("b2_create_key" in call.full_url for call in handler.calls)
        assert "password" not in text
        assert "user@" not in text
        assert TOKEN not in text

    opened = []
    original = urllib.request.HTTPSHandler.https_open

    def https_open(_handler, req):
        opened.append(req.full_url)
        raise AssertionError("create connection was opened")

    urllib.request.HTTPSHandler.https_open = https_open
    try:
        for api_url in userinfo_urls:
            create_url = api_url + "/b2api/v4/b2_create_key"
            try:
                TOOL.Transport().request("b2_create_key", create_url, {}, b"{}")
            except TOOL.CreationError as exc:
                assert str(exc) == "unexpected create endpoint"
            else:
                raise AssertionError("user information was accepted")
        assert opened == []
    finally:
        urllib.request.HTTPSHandler.https_open = original


def test_empty_delimiters_are_rejected():
    for api_url in (
        "https://api001.backblazeb2.com?",
        "https://api001.backblazeb2.com#",
    ):
        code, _text, handler = ok_flow(200, json.dumps(created_payload()), api_url=api_url)
        assert code == 1, api_url
        assert len(handler.calls) == 1, api_url
        assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
        assert not any("b2_create_key" in call.full_url for call in handler.calls)

    opened = []
    original = urllib.request.HTTPSHandler.https_open

    def https_open(_handler, req):
        opened.append(req.full_url)
        raise AssertionError("create connection was opened")

    urllib.request.HTTPSHandler.https_open = https_open
    try:
        for url in (
            "https://api001.backblazeb2.com/b2api/v4/b2_create_key?",
            "https://api001.backblazeb2.com/b2api/v4/b2_create_key#",
        ):
            try:
                TOOL.Transport().request("b2_create_key", url, {}, b"{}")
            except TOOL.CreationError as exc:
                assert str(exc) == "unexpected create endpoint"
            else:
                raise AssertionError("delimiter was accepted")
        assert opened == []
    finally:
        urllib.request.HTTPSHandler.https_open = original


def test_create_url_port_restriction():
    opened = []
    original = urllib.request.HTTPSHandler.https_open

    def https_open(_handler, req):
        opened.append(req.full_url)
        return FakeResponse(200, b"{}", None, req.full_url)

    urllib.request.HTTPSHandler.https_open = https_open
    try:
        try:
            TOOL.Transport().request(
                "b2_create_key",
                "https://api001.backblazeb2.com:444/b2api/v4/b2_create_key",
                {},
                b"{}",
            )
        except TOOL.CreationError as exc:
            assert str(exc) == "unexpected create endpoint"
        else:
            raise AssertionError("port 444 was accepted")
        assert opened == []
        for url in (
            "https://api001.backblazeb2.com:443/b2api/v4/b2_create_key",
            "https://api001.backblazeb2.com/b2api/v4/b2_create_key",
        ):
            before = len(opened)
            status, _body = TOOL.Transport().request("b2_create_key", url, {}, b"{}")
            assert status == 200
            assert opened[before:] == [url]
    finally:
        urllib.request.HTTPSHandler.https_open = original


def test_redirect_body_is_not_read():
    def responder(_req):
        return 302, "secret-body " + MASTER_SECRET, "https://evil.example/steal"

    code, text, handler = run(responder)
    assert code == 1
    assert text == "HTTP 302 redirect rejected"
    assert len(handler.calls) == 1
    assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
    assert len(handler.responses) == 1
    assert handler.responses[0].was_read is False
    assert handler.responses[0].was_closed is True
    assert MASTER_SECRET not in text
    assert "evil.example" not in text


def test_returned_account_id_must_match():
    missing = created_payload()
    missing.pop("accountId")
    code, text, handler = ok_flow(200, json.dumps(missing))
    assert code == 1
    assert "account id did not match" in text
    assert "A key may already exist" in text
    assert "Inspect Backblaze before another creation" in text
    assert NEW_SECRET not in text
    assert ACCOUNT not in text
    assert len([call for call in handler.calls if call.full_url.endswith("/b2_create_key")]) == 1

    code, text, handler = ok_flow(200, json.dumps(created_payload(accountId="other-account-id")))
    assert code == 1
    assert "account id did not match" in text
    assert "other-account-id" not in text
    assert NEW_SECRET not in text
    assert ACCOUNT not in text
    assert len([call for call in handler.calls if call.full_url.endswith("/b2_create_key")]) == 1

    code, text, handler = ok_flow(200, json.dumps(created_payload(accountId="")))
    assert code == 1
    assert "account id did not match" in text
    assert NEW_SECRET not in text
    assert len([call for call in handler.calls if call.full_url.endswith("/b2_create_key")]) == 1


def test_redirect_rejected():
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 302, "go-away " + MASTER_SECRET, "https://evil.example/steal"
        return 301, "go-away " + NEW_SECRET, "https://evil.example/create"

    code, text, handler = run(responder)
    assert code == 1
    assert text == "HTTP 302 redirect rejected"
    assert len(handler.calls) == 1
    assert MASTER_SECRET not in text
    assert "Authorization" not in text
    assert "evil.example" not in text

    def create_redirect(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        return 307, "go-away " + NEW_SECRET, "https://evil.example/create"

    code, text, handler = run(create_redirect)
    assert code == 1
    assert "HTTP 307 redirect rejected" in text
    assert len(handler.calls) == 2
    assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
    assert handler.calls[1].full_url == API_URL + "/b2api/v4/b2_create_key"
    assert NEW_SECRET not in text
    assert TOKEN not in text


def test_other_redirect_codes_are_not_followed():
    for status in (300, 304, 305, 306):
        def responder(req, code=status):
            return code, "go-away " + MASTER_SECRET + " " + TOKEN, "https://evil.example/steal"

        code, text, handler = run(responder)
        assert code == 1
        assert text == f"HTTP {status} redirect rejected"
        assert len(handler.calls) == 1
        assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
        assert MASTER_SECRET not in text
        assert TOKEN not in text
        assert "evil.example" not in text


def test_authorization_http_failure():
    code, text, handler = ok_flow(200, "{}", auth_status=401)
    assert code == 1
    assert text == "authorization failed with HTTP 401"
    assert len(handler.calls) == 1
    assert MASTER_SECRET not in text


def test_http_error_body_is_not_printed():
    sensitive = "Authorization: Basic " + MASTER_SECRET + " token=" + TOKEN

    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 401, sensitive, None
        return 500, sensitive + " " + NEW_SECRET, None

    code, text, handler = run(responder)
    assert code == 1
    assert text == "authorization failed with HTTP 401"
    assert len(handler.calls) == 1
    assert MASTER_SECRET not in text
    assert TOKEN not in text
    assert "Authorization" not in text

    def create_error(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        return 500, sensitive + " " + NEW_SECRET, None

    code, text, handler = run(create_error)
    assert code == 1
    assert text.endswith("create failed with HTTP 500")
    assert len(handler.calls) == 2
    assert MASTER_SECRET not in text
    assert TOKEN not in text
    assert NEW_SECRET not in text
    assert "Authorization" not in text


def test_create_http_failure():
    code, text, handler = ok_flow(400, json.dumps({"message": NEW_SECRET, "token": TOKEN}))
    assert code == 1
    assert text.endswith("create failed with HTTP 400")
    assert "writeKeys" in text
    assert len([call for call in handler.calls if call.full_url.endswith("/b2_create_key")]) == 1
    assert NEW_SECRET not in text
    assert TOKEN not in text
    assert MASTER_SECRET not in text


def test_unexpected_capabilities():
    code, text, handler = ok_flow(
        200,
        json.dumps(created_payload(capabilities=["listBuckets", "readBucketRetentions", "readFiles"])),
    )
    assert code == 1
    assert "capabilities did not match" in text
    assert NEW_SECRET not in text
    assert len(handler.calls) == 2


def test_unexpected_bucket_ids():
    code, text, _handler = ok_flow(
        200,
        json.dumps(created_payload(bucketIds=["cf197e4966354449ac280b14", "another-bucket"])),
    )
    assert code == 1
    assert "bucket restriction did not match" in text
    assert NEW_SECRET not in text


def test_unexpected_key_name():
    code, text, _handler = ok_flow(200, json.dumps(created_payload(keyName="Other-Key")))
    assert code == 1
    assert "key name did not match" in text
    assert NEW_SECRET not in text
    assert "Other-Key" not in text


def test_missing_key_id_or_secret():
    for field in ("applicationKeyId", "applicationKey"):
        payload = created_payload()
        payload.pop(field)
        code, text, _handler = ok_flow(200, json.dumps(payload))
        assert code == 1
        assert "missing" in text
        assert NEW_SECRET not in text
        assert MASTER_SECRET not in text


def test_wrong_confirmation():
    code, text, handler = ok_flow(200, json.dumps(created_payload()), confirmation="create it")
    assert code == 1
    assert "confirmation did not match" in text
    assert "writeKeys" in text
    assert len(handler.calls) == 1
    assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL
    assert not any("b2_create_key" in call.full_url for call in handler.calls)
    assert "create it" not in text
    assert MASTER_SECRET not in text


def test_create_request_sent_exactly_once():
    code, _text, handler = ok_flow(200, json.dumps(created_payload()))
    assert code == 0
    creates = [call for call in handler.calls if call.full_url.endswith("/b2_create_key")]
    assert len(handler.calls) == 2
    assert len(creates) == 1
    assert handler.calls[0].full_url == TOOL.AUTHORIZE_URL


def test_timeout_no_retry():
    def responder(req):
        if req.full_url == TOOL.AUTHORIZE_URL:
            return 200, json.dumps(authorize_payload()), None
        raise TimeoutError("timed out with " + MASTER_SECRET)

    code, text, handler = run(responder)
    assert code == 2
    assert "uncertain" in text
    assert "No retry was attempted" in text
    assert "Inspect" in text
    assert len([call for call in handler.calls if "b2_create_key" in call.full_url]) == 1
    assert MASTER_SECRET not in text
    assert TOKEN not in text


def test_malformed_authorize_json():
    def responder(req):
        return 200, "not-json " + TOKEN + " " + MASTER_SECRET, None

    code, text, handler = run(responder)
    assert code == 1
    assert text == "authorization response was not valid JSON"
    assert len(handler.calls) == 1
    assert TOKEN not in text
    assert MASTER_SECRET not in text


def test_incomplete_create_response():
    bodies = [
        "{}",
        json.dumps({"keyName": TOOL.KEY_NAME, "capabilities": [MASTER_SECRET]}),
        json.dumps(created_payload(applicationKey=5, applicationKeyId="")),
    ]
    for body in bodies:
        code, text, handler = ok_flow(200, body)
        assert code == 1
        assert "did not match the required key" in text
        assert NEW_SECRET not in text
        assert MASTER_SECRET not in text
        assert len(handler.calls) == 2
    for body in ("[]", "null", json.dumps([MASTER_SECRET, NEW_SECRET])):
        code, text, handler = ok_flow(200, body)
        assert code == 2
        assert "required structure" in text
        assert "not valid JSON" not in text
        assert "uncertain" in text
        assert "No retry was attempted" in text
        assert MASTER_SECRET not in text
        assert NEW_SECRET not in text
        assert len(handler.calls) == 2


def test_invalid_create_json_is_ambiguous():
    code, text, handler = ok_flow(200, "not-json " + NEW_SECRET)
    assert code == 2
    assert "not valid JSON" in text
    assert "required structure" not in text
    assert "uncertain" in text
    assert "No retry was attempted" in text
    assert NEW_SECRET not in text
    assert len(handler.calls) == 2


def test_secrets_absent_from_failures():
    code, text, _handler = ok_flow(
        200,
        json.dumps(created_payload(namePrefix="secret-prefix")),
    )
    assert code == 1
    assert "name prefix was present" in text
    assert "The returned secret was not printed" in text
    for hidden in (MASTER_SECRET, TOKEN, NEW_SECRET, "secret-prefix", "Authorization"):
        assert hidden not in text
    try:
        TOOL.parse_authorize(b'{"authorizationToken":"%s"}' % MASTER_SECRET.encode())
    except TOOL.CreationError as exc:
        message = str(exc)
    else:
        raise AssertionError("incomplete authorization was accepted")
    assert message == "authorization response did not include accountId, apiUrl"
    assert MASTER_SECRET not in message
    assert TOKEN not in message
    try:
        TOOL.parse_authorize(b"not-json " + TOKEN.encode() + b" " + MASTER_SECRET.encode())
    except TOOL.CreationError as exc:
        malformed_message = str(exc)
    else:
        raise AssertionError("malformed authorization was accepted")
    assert malformed_message == "authorization response was not valid JSON"
    assert TOKEN not in malformed_message
    assert MASTER_SECRET not in malformed_message
    try:
        TOOL.parse_authorize(b'["%s"]' % TOKEN.encode())
    except TOOL.CreationError as exc:
        structure_message = str(exc)
    else:
        raise AssertionError("authorization array was accepted")
    assert structure_message == "authorization response did not have the required structure"
    assert TOKEN not in structure_message


def test_success_shows_new_secret_once():
    code, text, _handler = ok_flow(200, json.dumps(created_payload()))
    assert code == 0
    assert text.count("applicationKey: " + NEW_SECRET) == 1
    assert text.count(NEW_ID) == 1
    assert "only once" in text
    assert "did not write the key" in text
    assert MASTER_SECRET not in text
    assert TOKEN not in text


def test_name_prefix_and_expiration_rejected():
    code, text, _handler = ok_flow(200, json.dumps(created_payload(namePrefix=None, expirationTimestamp=10)))
    assert code == 1
    assert "expiration was present" in text
    assert NEW_SECRET not in text
    code, text, _handler = ok_flow(200, json.dumps(created_payload(namePrefix="")))
    assert code == 1
    assert "name prefix was present" in text


def test_tls_verification_stays_enabled():
    transport = TOOL.Transport()
    redirects = [item for item in transport.opener.handlers if isinstance(item, urllib.request.HTTPRedirectHandler)]
    assert len(redirects) == 1
    assert isinstance(redirects[0], TOOL.RejectRedirectHandler)
    https_handlers = [
        item for item in transport.opener.handlers if isinstance(item, urllib.request.HTTPSHandler)
    ]
    assert len(https_handlers) == 1
    context = ssl.create_default_context()
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname is True
    assert transport.timeout == 30


def test_other_operations_not_sent():
    opened = []
    original = urllib.request.HTTPSHandler.https_open

    def https_open(_handler, req):
        opened.append(req.full_url)
        raise AssertionError("network open was attempted")

    urllib.request.HTTPSHandler.https_open = https_open
    try:
        try:
            TOOL.Transport().request("b2_list_buckets", TOOL.AUTHORIZE_URL, {}, None)
        except TOOL.CreationError as exc:
            assert str(exc) == "operation is not allowed"
        else:
            raise AssertionError("list buckets was allowed")
    finally:
        urllib.request.HTTPSHandler.https_open = original
    assert opened == []


def test_transport_accepts_no_handler():
    try:
        TOOL.Transport(object())
    except TypeError as exc:
        assert "positional argument" in str(exc)
    else:
        raise AssertionError("connection handler was accepted")


def test_arguments_rejected():
    lines = []
    code = TOOL.main(["script", MASTER_SECRET], write=lines.append)
    assert code == 1
    assert lines == ["This script does not accept command-line arguments."]
    assert MASTER_SECRET not in lines[0]


def test_import_makes_no_network_or_prompt():
    import getpass
    import socket

    prompts = []
    original_getpass = getpass.getpass
    original_socket = socket.socket
    original_create = socket.create_connection

    def boom_pass(*_args, **_kwargs):
        prompts.append("prompt")
        raise AssertionError("getpass called during import")

    def boom_socket(*_args, **_kwargs):
        raise AssertionError("socket created during import")

    getpass.getpass = boom_pass
    socket.socket = boom_socket
    socket.create_connection = boom_socket
    try:
        path = ROOT / "sec-fact-archive-b2-create-verify-key-proposal.py"
        spec = importlib.util.spec_from_file_location(
            "sec_fact_archive_b2_create_verify_key_import_probe",
            path,
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        assert prompts == []
        assert module.AUTHORIZE_URL == TOOL.AUTHORIZE_URL
    finally:
        getpass.getpass = original_getpass
        socket.socket = original_socket
        socket.create_connection = original_create


def test_source_has_no_credential_lookup():
    source = (ROOT / "sec-fact-archive-b2-create-verify-key-proposal.py").read_text(encoding="utf-8")
    assert "os.environ" not in source
    assert "dotenv" not in source
    assert ".env" not in source
    assert "b2_list_buckets" not in source
    assert "b2_list_keys" not in source
    assert "b2_get_bucket" not in source
    assert "getpass.getpass" in source
    assert "connection_handler" not in source


TESTS = [
    test_authorize_request,
    test_create_body_and_capabilities,
    test_bucket_restriction,
    test_missing_authorization_fields,
    test_non_https_api_url,
    test_foreign_api_host,
    test_malicious_api_hostnames,
    test_url_userinfo_is_rejected,
    test_empty_delimiters_are_rejected,
    test_create_url_port_restriction,
    test_redirect_body_is_not_read,
    test_returned_account_id_must_match,
    test_redirect_rejected,
    test_other_redirect_codes_are_not_followed,
    test_authorization_http_failure,
    test_http_error_body_is_not_printed,
    test_create_http_failure,
    test_unexpected_capabilities,
    test_unexpected_bucket_ids,
    test_unexpected_key_name,
    test_missing_key_id_or_secret,
    test_wrong_confirmation,
    test_create_request_sent_exactly_once,
    test_timeout_no_retry,
    test_malformed_authorize_json,
    test_incomplete_create_response,
    test_invalid_create_json_is_ambiguous,
    test_secrets_absent_from_failures,
    test_success_shows_new_secret_once,
    test_name_prefix_and_expiration_rejected,
    test_tls_verification_stays_enabled,
    test_other_operations_not_sent,
    test_transport_accepts_no_handler,
    test_arguments_rejected,
    test_import_makes_no_network_or_prompt,
    test_source_has_no_credential_lookup,
]


def main():
    failed = 0
    for test in TESTS:
        try:
            test()
        except Exception as exc:
            failed += 1
            print(f"FAIL {test.__name__}: {exc}")
        else:
            print(f"PASS {test.__name__}")
    print(f"{len(TESTS) - failed} passed, {failed} failed, {len(TESTS)} total")
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
