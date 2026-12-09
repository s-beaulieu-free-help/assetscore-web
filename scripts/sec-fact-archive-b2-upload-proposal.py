"""Proposal for a future AssetScore SEC archive upload. It does not upload.

Official behavior used here:
https://www.backblaze.com/apidocs/b2-authorize-account
https://www.backblaze.com/apidocs/b2-get-upload-url
https://www.backblaze.com/apidocs/b2-upload-file
https://www.backblaze.com/apidocs/b2-list-file-versions
https://www.backblaze.com/docs/cloud-storage-upload-files-with-the-native-api
https://www.backblaze.com/docs/cloud-storage-enable-object-lock-with-the-native-api
https://www.backblaze.com/docs/cloud-storage-application-key-capabilities

No approved Compliance retainUntilTimestamp is stored in this module.
1,827 days is not converted into a timestamp. Importing this module does not
connect to Backblaze. Request builders are in-memory only. The future upload
adapter would stream request["stream"] to the upload URL; Transport.upload
refuses before that adapter exists.

A process restart drops every session, upload URL, and recovery epoch. This
module does not write recovery state to disk. An interrupted upload cannot
resume in a new process, and the new process must not treat the prefix as
empty. That case needs a separate, authorized investigation. SyntheticResponse
fixtures are for offline tests. They are not live-transport evidence, and this
revision has no adapter that can mint a trusted live response.
"""

import hashlib
import os
import secrets
import ssl
import stat
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BUCKET_NAME = "AssetScore"
BUCKET_ID = "cf197e4966354449ac280b14"
UPLOAD_CAPABILITIES = ["writeFiles", "writeFileRetentions"]
READ_CAPABILITIES = ["listFiles", "readFileRetentions"]
ARCHIVE_ID = "ce10a68837e698e9e998fd47e691eaaded6616e08ce8a29b267a65d33bc0e1d7"
SCHEMA_VERSION = "sec-fact-archive-1"
PART_COUNT = 65
ROW_COUNT = 12975582
BYTE_COUNT = 954266999
OBJECT_PREFIX = "sec-fact-archive-1/" + ARCHIVE_ID + "/"
APPROVED_RETAIN_UNTIL_MS = None
API_HOST = __import__("re").compile(r"^api[0-9]{3}\.backblazeb2\.com$")
UPLOAD_HOST = __import__("re").compile(r"^pod-[0-9]{3}-[0-9]{4}-[0-9]{2}\.backblaze\.com$")
PART_NAME = __import__("re").compile(r"^part-[0-9]{4}\.parquet$")
SHA256_TEXT = __import__("re").compile(r"^[0-9a-f]{64}$")
SHA1_TEXT = __import__("re").compile(r"^[0-9a-f]{40}$")
TOKEN_BODY = __import__("re").compile(r"^[A-Za-z0-9_]+$")
CVT_TEXT = __import__("re").compile(r"^c[0-9]{3}_v[0-9]{7}_t[0-9]{4}$")
ALLOWED_OPERATIONS = frozenset({
    "b2_authorize_account",
    "b2_list_file_versions",
    "b2_get_upload_url",
    "b2_upload_file",
})
MISSING_RETENTION_DECISION = (
    "an approved Compliance retainUntilTimestamp has not been supplied; "
    "1,827 days was not converted into a timestamp"
)
EMPTY_VERIFICATION = "NO OBJECTS FOUND — per-object retention has not been verified."
UNAPPROVED_THRESHOLD = (
    "NO APPROVED RETENTION THRESHOLD — per-object retention has not been verified."
)
REMOTE_SHA256_STATUS = (
    "REMOTE SHA-256 VERIFICATION OUTSTANDING — listing contentSha1 is not SHA-256; "
    "a separate readFiles-only download verification has not been authorized"
)
CHUNK_BYTES = 1024 * 1024
MAX_PART_BYTES = 32 * 1024 * 1024
MAX_RESPONSE_BYTES = 1024 * 1024
MAX_CONTENT_LENGTH = 2**63 - 1
_RETRY = {}
_PROCESS_ID = secrets.token_hex(16)
_AUTH_SEAL = object()
_UPLOAD_SEAL = object()
_SESSION_SEAL = object()
_LIST_SEAL = object()
_URL_SEAL = object()
_LIVE_MINT = object()
_SESSION = None
AUTHORIZE_URL = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
READ_OPERATIONS = frozenset({"b2_authorize_account", "b2_list_file_versions"})
UPLOAD_OPERATIONS = frozenset({"b2_authorize_account", "b2_get_upload_url", "b2_upload_file"})


class UploadError(Exception):
    pass


class PolicyError(UploadError):
    pass


class AmbiguousOutcome(UploadError):
    pass


class SecretContext(dict):
    """In-memory API context. Its text form never includes a token or upload URL.

    An upload context also keeps an issuance snapshot. Later mutation of the
    dictionary does not change that snapshot. The snapshot is not a
    cryptographic seal. Code in this process that reaches the private
    attribute can still alter it.
    """

    def __init__(self, mapping=None, snapshot=None):
        super().__init__({} if mapping is None else mapping)
        issued = None
        if snapshot is not None:
            issued = dict(snapshot)
        object.__setattr__(self, "_issued", issued)

    def __repr__(self):
        visible = []
        for key in sorted(self):
            if key in ("authorizationToken", "uploadUrl") or "token" in key.lower() or "url" in key.lower():
                visible.append(repr(key) + ": '<redacted>'")
            else:
                visible.append(repr(key) + ": " + repr(self[key]))
        return "SecretContext({" + ", ".join(visible) + "})"


class SyntheticResponse:
    """Offline fixture bound to one issued request. Not live-transport evidence."""

    def __init__(self, payload, request, operation):
        if type(request) is not ApiRequest or not isinstance(operation, str) or operation == "":
            raise UploadError("synthetic response was not bound to this request")
        self.payload = payload
        self.request = request
        self.operation = operation
        self.session_id = request.get("sessionId")
        self.process_id = request.get("processId")
        self.endpoint = request.get("url")
        self.provenance = "synthetic"

    def __repr__(self):
        return "SyntheticResponse(provenance='synthetic', operation=" + repr(self.operation) + ")"


class LiveTransportResponse:
    """Placeholder for a future transport. Callers cannot mint one."""

    def __init__(self, mint, payload, request):
        if mint is not _LIVE_MINT:
            raise UploadError("live response cannot be minted by a caller")
        self.payload = payload
        self.request = request
        self.provenance = "live"


def _synthetic_payload(response, request, operation):
    """Return a fixture body only when it was bound to this exact request.

    A plain dictionary is not a response. A live-transport object cannot be
    accepted because this revision has no trusted transport.
    """
    if isinstance(response, dict):
        raise UploadError("caller dictionary is not a verified response")
    if type(response) is LiveTransportResponse or getattr(response, "provenance", None) == "live":
        raise UploadError("live transport is not authorized")
    if type(response) is not SyntheticResponse or response.provenance != "synthetic":
        raise UploadError("response provenance was not recognized")
    if (
        response.operation != operation
        or response.request is not request
        or response.session_id != request.get("sessionId")
        or response.process_id != _PROCESS_ID
        or response.endpoint != request.get("url")
    ):
        raise UploadError("synthetic response was not bound to this request")
    return response.payload


def accept_live_transport_response(response):
    """Fail closed. Synthetic fixtures and caller objects are not live evidence."""
    raise UploadError("live transport is not authorized")


class ApiRequest(dict):
    """Request object. Its text form names the operation and omits headers."""

    def __repr__(self):
        return (
            "ApiRequest(operation="
            + repr(self.get("operation"))
            + ", keyRole="
            + repr(self.get("keyRole"))
            + ")"
        )


def expected_names():
    return [f"part-{index:04d}.parquet" for index in range(PART_COUNT)]


def object_name(filename):
    if filename not in set(expected_names()):
        raise UploadError("part filename was not one of the 65 archive parts")
    return OBJECT_PREFIX + filename


def encode_b2_name(name):
    return urllib.parse.quote(name, safe="/")


def _exact_int(value, expected, label):
    if isinstance(value, bool) or not isinstance(value, int):
        raise UploadError(label + " was malformed")
    if value != expected:
        raise UploadError(label + " did not match")


def validate_manifest(payload):
    if not isinstance(payload, dict):
        raise UploadError("upload manifest was malformed")
    if payload.get("archiveId") != ARCHIVE_ID:
        raise UploadError("archive id did not match")
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        raise UploadError("schema version did not match")
    _exact_int(payload.get("partCount"), PART_COUNT, "part count")
    _exact_int(payload.get("rowCount"), ROW_COUNT, "row count")
    _exact_int(payload.get("bytes"), BYTE_COUNT, "aggregate byte count")
    parts = payload.get("parts")
    if not isinstance(parts, list):
        raise UploadError("upload manifest parts were malformed")
    expected = expected_names()
    if [item.get("filename") if isinstance(item, dict) else None for item in parts] != expected:
        names = [item.get("filename") for item in parts if isinstance(item, dict)]
        if len(names) != len(set(names)):
            raise UploadError("upload manifest contained a duplicate filename")
        if set(names) != set(expected) or len(names) != len(expected):
            raise UploadError("upload manifest did not contain exactly the 65 archive parts")
        raise UploadError("upload manifest part order was not the archive order")
    total = 0
    records = []
    for item, name in zip(parts, expected):
        if not isinstance(item, dict):
            raise UploadError("upload manifest part was malformed")
        size = item.get("bytes")
        digest = item.get("sha256")
        if isinstance(size, bool) or not isinstance(size, int) or size < 1:
            raise UploadError("part size was malformed")
        if not isinstance(digest, str) or SHA256_TEXT.fullmatch(digest) is None:
            raise UploadError("part sha256 was malformed")
        total += size
        records.append({"filename": name, "bytes": size, "sha256": digest})
    if total != BYTE_COUNT:
        raise UploadError("aggregate byte count did not match")
    return records


def require_timestamp(value):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise UploadError("retention timestamp was malformed")
    return value


def validate_retention(mode, timestamp, approved):
    """Require an explicit approved Compliance timestamp. Never invent one."""
    if approved is None:
        raise PolicyError(MISSING_RETENTION_DECISION)
    require_timestamp(approved)
    if not isinstance(mode, str) or mode != "compliance":
        raise UploadError("retention mode must be compliance")
    require_timestamp(timestamp)
    if timestamp < approved:
        raise UploadError("retention timestamp is below the approved threshold")
    return timestamp


def approved_retain_until():
    return validate_retention("compliance", APPROVED_RETAIN_UNTIL_MS, APPROVED_RETAIN_UNTIL_MS)


def build_upload_headers(filename, size, sha1, mode, timestamp, approved):
    validate_retention(mode, timestamp, approved)
    if isinstance(size, bool) or not isinstance(size, int) or size < 1:
        raise UploadError("part size was malformed")
    if not isinstance(sha1, str) or SHA1_TEXT.fullmatch(sha1) is None:
        raise UploadError("content SHA-1 was malformed")
    if sha1 in ("do_not_verify", "hex_digits_at_end"):
        raise UploadError("content SHA-1 was malformed")
    headers = {
        "X-Bz-File-Name": encode_b2_name(object_name(filename)),
        "Content-Type": "application/octet-stream",
        "Content-Length": str(size),
        "X-Bz-Content-Sha1": sha1,
        "X-Bz-File-Retention-Mode": "compliance",
        "X-Bz-File-Retention-Retain-Until-Timestamp": str(timestamp),
    }
    require_upload_headers(headers)
    return headers


def _ascii_decimal(value):
    """True only for a non-empty string of ASCII digits 0-9."""
    if type(value) is not str or value == "":
        return False
    for character in value:
        if character < "0" or character > "9":
            return False
    return True


def _decimal_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        raise UploadError("object size was malformed") from None


def _header_positive_int(value, label):
    """Accept a positive ASCII decimal. Zero is not a valid header length or timestamp."""
    if type(value) is int:
        number = value
    elif _ascii_decimal(value) and not (len(value) > 1 and value[0] == "0") and len(value) <= 19:
        number = _decimal_int(value)
    else:
        raise UploadError(label + " was malformed")
    if type(number) is not int or number < 1 or number > MAX_CONTENT_LENGTH:
        raise UploadError(label + " was malformed")
    return number


def require_upload_headers(headers):
    """Validate header values themselves. Do not trust the builder."""
    required = (
        "X-Bz-File-Name",
        "Content-Type",
        "Content-Length",
        "X-Bz-Content-Sha1",
        "X-Bz-File-Retention-Mode",
        "X-Bz-File-Retention-Retain-Until-Timestamp",
    )
    if not isinstance(headers, dict) or any(
        key not in headers or not isinstance(headers[key], str) or headers[key] == "" for key in required
    ):
        raise UploadError("explicit retention headers were missing")
    if headers["Content-Type"] != "application/octet-stream":
        raise UploadError("content type was malformed")
    _header_positive_int(headers["Content-Length"], "content length")
    if SHA1_TEXT.fullmatch(headers["X-Bz-Content-Sha1"]) is None:
        raise UploadError("content SHA-1 was malformed")
    if headers["X-Bz-Content-Sha1"] in ("do_not_verify", "hex_digits_at_end"):
        raise UploadError("content SHA-1 was malformed")
    if headers["X-Bz-File-Retention-Mode"] != "compliance":
        raise UploadError("retention mode must be compliance")
    _header_positive_int(headers["X-Bz-File-Retention-Retain-Until-Timestamp"], "retention timestamp")


def confirm_part(record, measured):
    size, digest, sha1 = measured
    if size != record["bytes"] or digest != record["sha256"]:
        raise UploadError("part bytes did not match the upload manifest")
    if not isinstance(sha1, str) or SHA1_TEXT.fullmatch(sha1) is None:
        raise UploadError("content SHA-1 was malformed")
    return sha1


def reject_existing(files):
    if not isinstance(files, list):
        raise UploadError("pre-upload listing was malformed")
    if files:
        raise UploadError("an object name already exists; upload was not started")


def part_path(directory, name):
    if not isinstance(name, str) or name != Path(name).name or "/" in name or "\\" in name or ".." in name:
        raise UploadError("part path escaped the parts directory")
    if PART_NAME.fullmatch(name) is None or name not in set(expected_names()):
        raise UploadError("part filename was not one of the 65 archive parts")
    root = Path(os.path.abspath(directory))
    path = root / name
    if path.parent != root:
        raise UploadError("part path escaped the parts directory")
    return root, path


class OpenedFile:
    """A bounded reader. read(size) never returns more than one chunk."""

    def __init__(self, data, attributes, file_type=1):
        self._data = bytes(data)
        self._offset = 0
        self.attributes = attributes
        self.file_type = file_type
        self.closed = False
        self.close_count = 0
        self.revision = 0

    def seek(self, offset):
        if self.closed:
            raise UploadError("part file was closed")
        if offset != 0:
            raise UploadError("part file seek was rejected")
        callback = getattr(self, "on_seek", None)
        if callback is not None:
            callback(self)
        self._offset = 0

    def read(self, size=CHUNK_BYTES):
        if self.closed:
            raise UploadError("part file was closed")
        if not isinstance(size, int) or size < 1 or size > CHUNK_BYTES:
            raise UploadError("part read exceeded the chunk bound")
        block = self._data[self._offset:self._offset + size]
        self._offset += len(block)
        return block

    def close(self):
        self.close_count += 1
        self.closed = True


def gate_file(attributes, file_type):
    if attributes & 0x400:
        raise UploadError("part file was a reparse point")
    if attributes & 0x10 or attributes & 0x40 or file_type != 1:
        raise UploadError("part file was not a regular file")


def source_identity(opened):
    """Identity visible without rereading the part.

    A handle contributes device, inode, size, and modification time. An
    in-memory reader contributes its revision and length. Windows and POSIX
    can both miss a writer who changes bytes without changing those fields.
    This is not an immutable copy, and it is not absolute protection.
    """
    descriptor = getattr(opened, "_descriptor", None)
    if type(descriptor) is int:
        try:
            info = os.fstat(descriptor)
        except OSError:
            raise UploadError("part source identity could not be checked") from None
        modified = info.st_mtime_ns if hasattr(info, "st_mtime_ns") else info.st_mtime
        return ("handle", info.st_dev, info.st_ino, info.st_size, modified)
    if hasattr(opened, "revision"):
        data = getattr(opened, "_data", None)
        if not isinstance(data, (bytes, bytearray)):
            raise UploadError("part source identity could not be checked")
        return ("memory", opened.revision, len(data))
    raise UploadError("part source identity could not be checked")


def hash_stream(read):
    """Hash one part. At most one chunk is retained."""
    sha256 = hashlib.sha256()
    sha1 = hashlib.sha1()
    size = 0
    while True:
        block = read(CHUNK_BYTES)
        if not block:
            break
        if not isinstance(block, (bytes, bytearray)) or len(block) > CHUNK_BYTES:
            raise UploadError("part read exceeded the chunk bound")
        size += len(block)
        if size > MAX_PART_BYTES:
            raise UploadError("part exceeds the per-part memory bound")
        sha256.update(block)
        sha1.update(block)
    return size, sha256.hexdigest(), sha1.hexdigest()


def hash_bytes(data):
    """Hash one small synthetic buffer. Real parts use hash_stream on a file."""
    if not isinstance(data, (bytes, bytearray)):
        raise UploadError("part bytes were malformed")
    if len(data) > MAX_PART_BYTES:
        raise UploadError("part exceeds the per-part memory bound")
    return len(data), hashlib.sha256(data).hexdigest(), hashlib.sha1(data).hexdigest()


def require_final_child(final_path, directory_final, name):
    if os.path.normcase(str(Path(final_path).parent)) != os.path.normcase(str(directory_final)):
        raise UploadError("part path escaped the parts directory")
    if os.path.normcase(Path(final_path).name) != os.path.normcase(name):
        raise UploadError("part path escaped the parts directory")


def _windows_final_path(handle):
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetFinalPathNameByHandleW.argtypes = [
        ctypes.c_void_p, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
    ]
    kernel32.GetFinalPathNameByHandleW.restype = wintypes.DWORD
    buffer = ctypes.create_unicode_buffer(32768)
    length = kernel32.GetFinalPathNameByHandleW(handle, buffer, len(buffer), 0)
    if length == 0 or length >= len(buffer):
        raise UploadError("part path could not be verified")
    text = buffer.value
    if text.startswith("\\\\?\\UNC\\"):
        text = "\\\\" + text[8:]
    elif text.startswith("\\\\?\\"):
        text = text[4:]
    return Path(text)


def _windows_relative_open(directory_handle, name):
    """Open name against a held directory handle.

    Win32 CreateFileW cannot take that handle as its root. NtCreateFile is the
    driver-documented ZwCreateFile call, not a stable Win32 application API.
    Holding the directory handle avoids re-walking the path. This does not
    freeze a writer that already has the file open, and it is not a claim of
    race-free safety before the directory handle itself is acquired.
    Offline tests on this tree do not validate reparse points, symlinks, or
    concurrent writers through NtCreateFile. A skipped symlink test is not
    evidence that Windows rejected one.
    """
    import ctypes
    from ctypes import wintypes

    class _UnicodeString(ctypes.Structure):
        _fields_ = [("length", wintypes.USHORT), ("maximum", wintypes.USHORT), ("buffer", wintypes.LPWSTR)]

    class _ObjectAttributes(ctypes.Structure):
        _fields_ = [
            ("length", wintypes.ULONG),
            ("root", wintypes.HANDLE),
            ("name", ctypes.POINTER(_UnicodeString)),
            ("attributes", wintypes.ULONG),
            ("security", ctypes.c_void_p),
            ("quality", ctypes.c_void_p),
        ]

    class _IoStatus(ctypes.Structure):
        _fields_ = [("pointer", ctypes.c_void_p), ("information", ctypes.c_size_t)]

    ntdll = ctypes.WinDLL("ntdll")
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll.NtCreateFile.argtypes = [
        ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, ctypes.POINTER(_ObjectAttributes),
        ctypes.POINTER(_IoStatus), ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
        wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
    ]
    ntdll.NtCreateFile.restype = wintypes.LONG
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = wintypes.BOOL
    encoded = ctypes.create_unicode_buffer(name)
    unicode_name = _UnicodeString()
    unicode_name.length = len(name) * 2
    unicode_name.maximum = unicode_name.length + 2
    unicode_name.buffer = ctypes.cast(encoded, wintypes.LPWSTR)
    objects = _ObjectAttributes()
    objects.length = ctypes.sizeof(_ObjectAttributes)
    objects.root = directory_handle
    objects.name = ctypes.pointer(unicode_name)
    objects.attributes = 0x40
    opened = wintypes.HANDLE()
    status = ntdll.NtCreateFile(
        ctypes.byref(opened), 0x120089, ctypes.byref(objects), ctypes.byref(_IoStatus()),
        None, 0, 1, 1, 0x200060, None, 0,
    )
    if status != 0 or not opened.value:
        if opened.value:
            kernel32.CloseHandle(opened.value)
        raise UploadError("part file could not be opened")
    return opened.value


class _WindowsStream:
    def __init__(self, descriptor, attributes, file_type):
        self._descriptor = descriptor
        self.attributes = attributes
        self.file_type = file_type
        self.closed = False
        self.close_count = 0

    def seek(self, offset):
        if self.closed or offset != 0:
            raise UploadError("part file seek was rejected")
        os.lseek(self._descriptor, 0, os.SEEK_SET)

    def read(self, size=CHUNK_BYTES):
        if self.closed:
            raise UploadError("part file was closed")
        if size > CHUNK_BYTES:
            raise UploadError("part read exceeded the chunk bound")
        return os.read(self._descriptor, size)

    def close(self):
        self.close_count += 1
        if self.close_count == 1:
            self.closed = True
            os.close(self._descriptor)


def _windows_read(root, path, name):
    import ctypes
    from ctypes import wintypes
    import msvcrt

    generic_read = 0x80000000
    share_read = 0x00000001
    open_existing = 3
    backup = 0x02000000
    open_reparse = 0x00200000
    attribute_reparse = 0x00000400
    attribute_directory = 0x00000010
    invalid = ctypes.c_void_p(-1).value
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.GetFileInformationByHandle.restype = wintypes.BOOL

    class _FileTime(ctypes.Structure):
        _fields_ = [("low", wintypes.DWORD), ("high", wintypes.DWORD)]

    class _ByHandle(ctypes.Structure):
        _fields_ = [
            ("attributes", wintypes.DWORD),
            ("created", _FileTime),
            ("accessed", _FileTime),
            ("written", _FileTime),
            ("volume", wintypes.DWORD),
            ("size_high", wintypes.DWORD),
            ("size_low", wintypes.DWORD),
            ("links", wintypes.DWORD),
            ("index_high", wintypes.DWORD),
            ("index_low", wintypes.DWORD),
        ]

    kernel32.GetFileInformationByHandle.argtypes = [ctypes.c_void_p, ctypes.POINTER(_ByHandle)]

    def open_handle(target, flags):
        handle = kernel32.CreateFileW(str(target), generic_read, share_read, None, open_existing, flags, None)
        if not handle or handle == invalid:
            raise UploadError("part file could not be opened")
        return handle

    def attributes_of(handle):
        info = _ByHandle()
        if not kernel32.GetFileInformationByHandle(handle, ctypes.byref(info)):
            raise UploadError("part file could not be opened")
        return info.attributes

    kernel32.GetFileType.argtypes = [ctypes.c_void_p]
    kernel32.GetFileType.restype = wintypes.DWORD
    directory = open_handle(root, backup | open_reparse)
    file_handle = None
    try:
        directory_attributes = attributes_of(directory)
        if directory_attributes & attribute_reparse:
            raise UploadError("parts directory was a reparse point")
        if (directory_attributes & attribute_directory) == 0:
            raise UploadError("parts directory was missing")
        directory_final = _windows_final_path(directory)
        if os.path.normcase(str(directory_final)) != os.path.normcase(os.path.abspath(str(root))):
            raise UploadError("parts directory path could not be verified")
        file_handle = _windows_relative_open(directory, name)
        attributes = attributes_of(file_handle)
        file_type = kernel32.GetFileType(file_handle)
        gate_file(attributes, file_type)
        require_final_child(_windows_final_path(file_handle), directory_final, name)
        descriptor = msvcrt.open_osfhandle(file_handle, os.O_RDONLY | os.O_BINARY)
        file_handle = None
        return _WindowsStream(descriptor, attributes, file_type)
    finally:
        if file_handle:
            kernel32.CloseHandle(file_handle)
        kernel32.CloseHandle(directory)


def _posix_directory(directory):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        raise UploadError("this platform cannot open a part without following a symbolic link")
    absolute = os.path.abspath(directory)
    directory_fd = os.open(os.sep, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in absolute.split(os.sep):
            if part in ("", "."):
                continue
            if part == "..":
                raise UploadError("part path escaped the parts directory")
            opened = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=directory_fd)
            os.close(directory_fd)
            directory_fd = opened
        result = directory_fd
        directory_fd = None
        return result
    except OSError:
        raise UploadError("part file could not be opened") from None
    finally:
        if directory_fd is not None:
            os.close(directory_fd)


class _PosixStream:
    def __init__(self, descriptor):
        self._descriptor = descriptor
        self.attributes = 0x20
        self.file_type = 1
        self.closed = False
        self.close_count = 0

    def seek(self, offset):
        if self.closed or offset != 0:
            raise UploadError("part file seek was rejected")
        os.lseek(self._descriptor, 0, os.SEEK_SET)

    def read(self, size=CHUNK_BYTES):
        if self.closed:
            raise UploadError("part file was closed")
        return os.read(self._descriptor, min(size, CHUNK_BYTES))

    def close(self):
        self.close_count += 1
        if self.close_count == 1:
            self.closed = True
            os.close(self._descriptor)


def _posix_file_flags():
    """Fail closed unless both no-follow and nonblocking opens are available."""
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_NONBLOCK"):
        raise UploadError(
            "this platform cannot open a part without following a symbolic link or blocking on a special file"
        )
    return os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def _posix_read(root, path, name):
    flags = _posix_file_flags()
    directory_fd = _posix_directory(root)
    try:
        descriptor = os.open(name, flags, dir_fd=directory_fd)
    except OSError:
        os.close(directory_fd)
        raise UploadError("part file could not be opened") from None
    os.close(directory_fd)
    try:
        info = os.fstat(descriptor)
        if stat.S_ISLNK(info.st_mode):
            raise UploadError("part file was a reparse point")
        if not stat.S_ISREG(info.st_mode):
            raise UploadError("part file was not a regular file")
        if hasattr(os, "set_blocking"):
            os.set_blocking(descriptor, True)
    except Exception:
        os.close(descriptor)
        raise
    return _PosixStream(descriptor)


def open_verified_part(directory, name):
    root, path = part_path(directory, name)
    if os.name == "nt":
        return _windows_read(root, path, name)
    return _posix_read(root, path, name)


def measure_part(directory, name, opener=None):
    if opener is None:
        opener = open_verified_part
    opened = opener(directory, name)
    try:
        gate_file(opened.attributes, opened.file_type)
        return hash_stream(opened.read)
    finally:
        opened.close()


def require_token(value, label):
    """Accept the characters in the published B2 token examples, including one or two trailing '='.

    The documented upload token ending in '=' is 77 characters, so this is not a
    canonical Base64-length check. '=', spaces, controls, and other characters fail.
    """
    if value is None:
        raise UploadError(label + " was missing")
    if isinstance(value, str) and value == "":
        raise UploadError(label + " was empty")
    if not isinstance(value, str):
        raise UploadError(label + " was malformed")
    if any(character.isspace() or ord(character) < 33 or ord(character) == 127 for character in value):
        raise UploadError(label + " was malformed")
    padding = 0
    for character in reversed(value):
        if character != "=":
            break
        padding += 1
    if padding > 2:
        raise UploadError(label + " was malformed")
    body = value[:-padding] if padding else value
    if "=" in body or TOKEN_BODY.fullmatch(body) is None:
        raise UploadError(label + " was malformed")
    return value


def validate_authorize_endpoint(url):
    """Accept only the fixed account-authorization URL, not an apiNNN API URL."""
    if not isinstance(url, str) or url != AUTHORIZE_URL:
        raise UploadError("authorization endpoint was rejected")
    parts = urllib.parse.urlsplit(url)
    if (
        parts.scheme != "https"
        or parts.username is not None
        or parts.password is not None
        or parts.hostname != "api.backblazeb2.com"
        or parts.port is not None
        or parts.path != "/b2api/v4/b2_authorize_account"
        or parts.query
        or parts.fragment
    ):
        raise UploadError("authorization endpoint was rejected")
    return AUTHORIZE_URL


def validate_api_url(url):
    if not isinstance(url, str):
        raise UploadError("authorization API URL was rejected")
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" or parts.username is not None or parts.password is not None:
        raise UploadError("authorization API URL was rejected")
    if "?" in url or "#" in url or parts.query or parts.fragment:
        raise UploadError("authorization API URL was rejected")
    if parts.path not in ("", "/"):
        raise UploadError("authorization API URL was rejected")
    if parts.port not in (None, 443) or not API_HOST.fullmatch(parts.hostname or ""):
        raise UploadError("authorization API URL was rejected")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def validate_authorization(payload, role):
    if role not in ("read", "upload"):
        raise UploadError("key role was not separated")
    capabilities = READ_CAPABILITIES if role == "read" else UPLOAD_CAPABILITIES
    if not isinstance(payload, dict):
        raise UploadError("authorization response was malformed")
    account_id = payload.get("accountId")
    if not isinstance(account_id, str) or account_id == "":
        raise UploadError("account identity was missing")
    api = payload.get("apiInfo")
    storage = api.get("storageApi") if isinstance(api, dict) else None
    allowed = storage.get("allowed") if isinstance(storage, dict) else None
    if not isinstance(storage, dict) or not isinstance(allowed, dict):
        raise UploadError("authorization response was malformed")
    if set(allowed) != {"buckets", "capabilities", "namePrefix"}:
        raise UploadError("authorization allowed fields did not match")
    found = allowed.get("capabilities")
    if (
        not isinstance(found, list)
        or not all(isinstance(item, str) for item in found)
        or sorted(found) != sorted(capabilities)
        or len(found) != len(capabilities)
    ):
        raise UploadError("authorization capabilities did not match")
    buckets = allowed.get("buckets")
    if not isinstance(buckets, list) or len(buckets) != 1 or not isinstance(buckets[0], dict):
        raise UploadError("authorization bucket scope did not match")
    entry = buckets[0]
    if set(entry) != {"id", "name"} or entry.get("id") != BUCKET_ID or entry.get("name") != BUCKET_NAME:
        raise UploadError("authorization bucket scope did not match")
    if allowed.get("namePrefix") not in (None, ""):
        raise UploadError("authorization name prefix was not empty")
    if "keyName" in payload and (not isinstance(payload.get("keyName"), str) or payload.get("keyName") == ""):
        raise UploadError("key name was malformed")
    return SecretContext({
        "accountId": account_id,
        "apiUrl": validate_api_url(storage.get("apiUrl")),
        "role": role,
        "capabilities": list(capabilities),
        "bucketId": BUCKET_ID,
        "bucketName": BUCKET_NAME,
        "authorizationToken": require_token(payload.get("authorizationToken"), "account authorization token"),
        "tokenKind": "account",
        "processId": _PROCESS_ID,
        "_authSeal": _AUTH_SEAL,
    })


def same_account(read_auth, upload_auth):
    account_token(read_auth, "read")
    account_token(upload_auth, "upload")
    if read_auth.get("role") != "read" or upload_auth.get("role") != "upload":
        raise UploadError("key role was not separated")
    if read_auth.get("accountId") != upload_auth.get("accountId"):
        raise UploadError("account identity did not match")
    if read_auth.get("capabilities") != list(READ_CAPABILITIES):
        raise UploadError("read-only key was used for an upload operation")
    if upload_auth.get("capabilities") != list(UPLOAD_CAPABILITIES):
        raise UploadError("upload key was used for a listing operation")
    return read_auth["accountId"]


def assert_key_separation(request):
    role = request.get("keyRole")
    operation = request.get("operation")
    if role == "read" and operation not in READ_OPERATIONS:
        raise UploadError("read-only key was used for an upload operation")
    if role == "upload" and operation not in UPLOAD_OPERATIONS:
        raise UploadError("upload key was used for a listing operation")
    if operation == "b2_list_file_versions" and role != "read":
        raise UploadError("upload key was used for a listing operation")
    if operation in {"b2_get_upload_url", "b2_upload_file"} and role != "upload":
        raise UploadError("read-only key was used for an upload operation")


def account_token(auth, role):
    """Revalidate an authorization context at the operation that uses it.

    A plain dictionary, a copy without the validation seal, or a context from
    another process is not proof that this process validated the key.
    """
    if type(auth) is not SecretContext or auth.get("_authSeal") is not _AUTH_SEAL:
        raise UploadError("authorization context was not issued by validation")
    if auth.get("processId") != _PROCESS_ID:
        raise UploadError("authorization context was not issued in this process")
    if auth.get("tokenKind") != "account":
        raise UploadError("upload authorization token was used where an account token is required")
    if auth.get("role") != role:
        if role == "read":
            raise UploadError("upload key was used for a listing operation")
        raise UploadError("read-only key was used for an upload operation")
    expected = list(READ_CAPABILITIES if role == "read" else UPLOAD_CAPABILITIES)
    if auth.get("capabilities") != expected:
        raise UploadError("authorization capabilities did not match")
    if auth.get("bucketId") != BUCKET_ID or auth.get("bucketName") != BUCKET_NAME:
        raise UploadError("authorization bucket scope did not match")
    if not isinstance(auth.get("accountId"), str) or auth.get("accountId") == "":
        raise UploadError("account identity was missing")
    validate_api_url(auth.get("apiUrl"))
    return require_token(auth.get("authorizationToken"), "account authorization token")


def build_authorize_request(role):
    if role not in ("read", "upload"):
        raise UploadError("key role was not separated")
    request = ApiRequest({
        "operation": "b2_authorize_account",
        "keyRole": role,
        "method": "GET",
        "url": validate_authorize_endpoint(AUTHORIZE_URL),
    })
    assert_key_separation(request)
    return request


def _require_read_session():
    """Return the session after the manifest and read key exist.

    Upload authorization is not required yet. A caller-supplied dictionary is
    not a session. The seal is an in-process marker, not a cryptographic proof.
    """
    session = _SESSION
    if (
        not isinstance(session, dict)
        or session.get("seal") is not _SESSION_SEAL
        or session.get("processId") != _PROCESS_ID
        or not isinstance(session.get("id"), str)
        or session.get("id") == ""
    ):
        raise UploadError("upload workflow gates have not passed")
    account_token(session.get("read"), "read")
    return session


def _is_recovery_read(auth):
    session = _SESSION if isinstance(_SESSION, dict) else None
    recovery = session.get("recovery") if isinstance(session, dict) else None
    return isinstance(recovery, dict) and auth is recovery.get("read")


def build_list_request(auth, start=None):
    session = _require_read_session()
    token = account_token(auth, "read")
    if auth is not session.get("read") and not _is_recovery_read(auth):
        raise UploadError("listing request was not bound to the validated read authorization")
    base = validate_api_url(auth.get("apiUrl"))
    body = {"bucketId": BUCKET_ID, "maxFileCount": 1000, "prefix": OBJECT_PREFIX}
    if start is not None:
        if (
            not isinstance(start, tuple)
            or len(start) != 2
            or not isinstance(start[0], str)
            or start[0] == ""
            or not isinstance(start[1], str)
            or start[1] == ""
        ):
            raise UploadError("pagination continuation was malformed")
        body["startFileName"] = start[0]
        body["startFileId"] = start[1]
    request = ApiRequest({
        "operation": "b2_list_file_versions",
        "keyRole": "read",
        "method": "POST",
        "url": base + "/b2api/v4/b2_list_file_versions",
        "headers": {"Authorization": token, "Content-Type": "application/json"},
        "body": body,
        "processId": _PROCESS_ID,
        "sessionId": session["id"],
        "readAuthId": id(auth),
        "_listSeal": _LIST_SEAL,
    })
    assert_key_separation(request)
    return request


def _retry_record(filename):
    if filename not in _RETRY:
        _RETRY[filename] = {"epoch": 0, "needs_fresh": False, "listing_open": None}
    return _RETRY[filename]


def begin_fresh_listing(filename):
    """Open a listing generation after an ambiguous upload of this filename.

    A listing built before this call, including an earlier empty pre-upload
    listing, cannot authorize a replacement URL.
    """
    if filename not in set(expected_names()):
        raise UploadError("part filename was not one of the 65 archive parts")
    state = _RETRY.get(filename)
    if not state or not state["needs_fresh"]:
        raise AmbiguousOutcome(
            "a fresh listing after the ambiguous upload is required; no retry"
        )
    state["listing_open"] = state["epoch"]
    return state["epoch"]


def stamp_listing_request(request, epoch):
    """Mark one list request as belonging to the generation from begin_fresh_listing."""
    if not isinstance(request, dict) or type(epoch) is not int or epoch < 1:
        raise UploadError("listing was malformed")
    request["listingEpoch"] = epoch
    return request


def permit_new_upload_url(filename, approved):
    """Compatibility name for assess_recovery. Caller exchanges are not accepted."""
    return assess_recovery(filename, approved)


def build_replacement_upload_url_request(auth, filename, approved):
    """Request a new upload URL only after recovery classifies the name as absent.

    The URL is bound to that one manifest record. It cannot upload a different
    part. The retired upload context is not restored.
    """
    if assess_recovery(filename, approved) != "absent":
        raise UploadError("an object name already exists; upload was not started")
    return build_get_upload_url_request(auth)


def _retire_upload_endpoint(upload_context, filename):
    """Make the current upload URL and token unusable for this filename.

    The epoch advances so only a listing started after this outcome can
    authorize a different upload context.
    """
    state = _retry_record(filename)
    state["epoch"] += 1
    state["needs_fresh"] = True
    state["listing_open"] = None
    if isinstance(upload_context, dict):
        upload_context["retired"] = True
        upload_context["retryBlocked"] = filename
        upload_context["uploadUrl"] = None
        upload_context["authorizationToken"] = None
        issued = getattr(upload_context, "_issued", None)
        if isinstance(issued, dict):
            issued["retired"] = True
            issued["uploadUrl"] = None
            issued["authorizationToken"] = None


def _require_session():
    """Return the session only after the empty-prefix preflight and upload key."""
    session = _require_read_session()
    if session.get("phase") != "ready" or session.get("preflight_empty") is not True:
        raise UploadError("upload workflow gates have not passed")
    account_token(session.get("upload"), "upload")
    if session["read"].get("accountId") != session["upload"].get("accountId"):
        raise UploadError("account identity did not match")
    return session


def clear_workflow():
    """Drop the in-process workflow. A saved listing or upload URL does not revive it."""
    global _SESSION
    _SESSION = None


def open_upload_session(manifest_payload, read_payload):
    """Validate the manifest and read key. Do not accept a caller listing.

    The upload key is not validated here. It can be bound only after
    complete_bound_preflight() has accepted an empty listing whose requests
    were issued from this session's read authorization. A failure leaves no
    session. This object seal is not a cryptographic boundary.
    """
    global _SESSION
    _SESSION = None
    records = validate_manifest(manifest_payload)
    if len(records) != PART_COUNT:
        raise UploadError("measured part count did not match")
    read_auth = validate_authorization(read_payload, "read")
    account_token(read_auth, "read")
    _SESSION = {
        "seal": _SESSION_SEAL,
        "processId": _PROCESS_ID,
        "id": secrets.token_hex(16),
        "phase": "read",
        "read": read_auth,
        "upload": None,
        "records": records,
        "accountId": read_auth["accountId"],
        "bound": [],
        "outstanding": None,
        "next_start": None,
        "preflight_final": False,
        "preflight_empty": False,
        "uploaded": {},
        "satisfied": set(),
        "known_sha1": {},
        "known_file_id": {},
        "url_request": None,
        "url_consumed": False,
        "upload_context": None,
        "recovery": None,
        "replacement": None,
    }
    return _SESSION


def session_read_auth():
    return _require_read_session()["read"]


def session_upload_auth():
    return _require_session()["upload"]


def issue_preflight_request():
    """Issue the next preflight list request from the session read key."""
    session = _require_read_session()
    if session.get("phase") != "read":
        raise UploadError("listing request was not bound to the validated read authorization")
    if session.get("outstanding") is not None:
        raise UploadError("listing exchange was not bound to this session")
    if session.get("preflight_final"):
        raise UploadError("listing was already complete")
    request = build_list_request(session["read"], session.get("next_start"))
    session["outstanding"] = request
    return request


def accept_preflight_response(request, response):
    """Bind one synthetic fixture to the outstanding preflight request, in order.

    A caller dictionary is rejected. A live response is rejected because no
    trusted transport is implemented.
    """
    session = _require_read_session()
    if session.get("phase") != "read" or request is not session.get("outstanding"):
        raise UploadError("listing exchange was not bound to this session")
    payload = _synthetic_payload(response, request, "b2_list_file_versions")
    session["bound"].append({"request": request, "response": payload})
    session["outstanding"] = None
    try:
        versions = validate_listing(session["bound"], require_final=False)
    except UploadError:
        session["bound"].pop()
        session["outstanding"] = request
        raise
    _files, token = continuation(payload)
    if token is None:
        session["preflight_final"] = True
        session["next_start"] = None
    else:
        session["preflight_final"] = False
        session["next_start"] = token
    session["versions"] = versions
    return versions


def complete_bound_preflight():
    """Accept only a finished empty listing issued by this session."""
    session = _require_read_session()
    if session.get("phase") != "read" or session.get("outstanding") is not None or not session.get("preflight_final"):
        raise UploadError("listing was incomplete")
    versions = validate_listing(session["bound"])
    reject_existing(versions)
    for entry in versions:
        name = entry.get("fileName")
        if not isinstance(name, str) or not name.startswith(OBJECT_PREFIX):
            raise UploadError("listing contained an object outside the archive prefix")
    session["preflight_empty"] = True
    session["versions"] = versions
    return versions


def bind_upload_authorization(upload_payload):
    """Validate the upload key only after the empty preflight is bound."""
    session = _require_read_session()
    if session.get("preflight_empty") is not True:
        raise UploadError("upload workflow gates have not passed")
    if session.get("upload") is not None or session.get("phase") == "ready":
        raise UploadError("upload key was not the authorized workflow key")
    upload_auth = validate_authorization(upload_payload, "upload")
    account_token(upload_auth, "upload")
    same_account(session["read"], upload_auth)
    session["upload"] = upload_auth
    session["phase"] = "ready"
    return upload_auth


def _record_identity(record):
    if not isinstance(record, dict):
        raise UploadError("upload records did not match the session manifest")
    return (record.get("filename"), record.get("bytes"), record.get("sha256"))


def require_session_records(records):
    """Reject any part list other than the session manifest, in that order."""
    session = _require_session()
    if not isinstance(records, list):
        raise UploadError("upload records did not match the session manifest")
    expected = [_record_identity(item) for item in session["records"]]
    found = [_record_identity(item) for item in records]
    if found != expected or len(found) != PART_COUNT:
        raise UploadError("upload records did not match the session manifest")
    return session["records"]


def require_session_record(record):
    """Accept one part only when its name, size, and SHA-256 match the session."""
    session = _require_session()
    identity = _record_identity(record)
    matches = [item for item in session["records"] if _record_identity(item) == identity]
    if len(matches) != 1:
        raise UploadError("upload records did not match the session manifest")
    filename = identity[0]
    if filename in session["uploaded"] or filename in session["satisfied"]:
        raise UploadError("part was already uploaded")
    return matches[0]


def build_get_upload_url_request(auth):
    session = _require_session()
    for state in _RETRY.values():
        if state.get("needs_fresh"):
            raise AmbiguousOutcome(
                "a fresh listing after the ambiguous upload is required; no retry"
            )
    token = account_token(auth, "upload")
    if auth is not session["upload"]:
        raise UploadError("upload key was not the authorized workflow key")
    base = validate_api_url(auth.get("apiUrl"))
    previous = session.get("url_request")
    if isinstance(previous, dict) and not session.get("url_consumed"):
        previous["_abandoned"] = True
    replacement = session.get("replacement")
    session["replacement"] = None
    request = ApiRequest({
        "operation": "b2_get_upload_url",
        "keyRole": "upload",
        "method": "GET",
        "url": base + "/b2api/v4/b2_get_upload_url?bucketId=" + urllib.parse.quote(BUCKET_ID, safe=""),
        "headers": {"Authorization": token},
        "processId": _PROCESS_ID,
        "sessionId": session["id"],
        "_urlSeal": _URL_SEAL,
        "replacement": replacement,
    })
    assert_key_separation(request)
    session["url_request"] = request
    session["url_consumed"] = False
    return request


def finish_preflight(exchanges):
    """Accept only a finished empty listing of the archive prefix."""
    versions = validate_listing(exchanges)
    for entry in versions:
        name = entry.get("fileName")
        if not isinstance(name, str) or not name.startswith(OBJECT_PREFIX):
            raise UploadError("listing contained an object outside the archive prefix")
    reject_existing(versions)
    return versions


def _query_pairs(query):
    if query == "":
        raise UploadError("upload URL was rejected")
    pairs = []
    for piece in query.split("&"):
        if piece.count("=") != 1:
            raise UploadError("upload URL was rejected")
        key, value = piece.split("=", 1)
        pairs.append((key, value))
    return pairs


def validate_upload_url(url):
    """Accept the two v4 upload URL shapes current B2 docs still publish.

    b2_get_upload_url's schema example is query style:
    /b2api/v4/b2_upload_file?cvt=c001_v0001005_t0027&bucket=<bucketId>
    b2_upload_file's current page example is path style:
    /b2api/v4/b2_upload_file/<bucketId>/c001_v0001007_t0042
    The API changelog does not retire either shape. The original string is
    returned unchanged. Any other shape is rejected.
    """
    if not isinstance(url, str) or "#" in url or "\\" in url:
        raise UploadError("upload URL was rejected")
    parts = urllib.parse.urlsplit(url)
    if (
        parts.scheme != "https"
        or parts.username is not None
        or parts.password is not None
        or parts.fragment
        or parts.port is not None
        or not UPLOAD_HOST.fullmatch(parts.hostname or "")
    ):
        raise UploadError("upload URL was rejected")
    if parts.path == "/b2api/v4/b2_upload_file":
        pairs = _query_pairs(parts.query)
        if [key for key, _value in pairs] != ["cvt", "bucket"]:
            raise UploadError("upload URL was rejected")
        cvt, bucket = pairs[0][1], pairs[1][1]
        if CVT_TEXT.fullmatch(cvt) is None or bucket != BUCKET_ID:
            raise UploadError("upload URL was rejected")
        return url
    if parts.query:
        raise UploadError("upload URL was rejected")
    segments = parts.path.split("/")
    if len(segments) != 6 or segments[0] != "" or segments[1:4] != ["b2api", "v4", "b2_upload_file"]:
        raise UploadError("upload URL was rejected")
    if segments[4] != BUCKET_ID or CVT_TEXT.fullmatch(segments[5]) is None:
        raise UploadError("upload URL was rejected")
    return url


def parse_upload_url_response(payload, request):
    """Accept an upload URL only for the session's outstanding URL request.

    payload must be a SyntheticResponse bound to that request. A caller
    dictionary is not accepted. No public function mints a live response.
    The returned context copies its credentials into an issuance snapshot.
    """
    session = _require_session()
    if (
        type(request) is not ApiRequest
        or request is not session.get("url_request")
        or request.get("_abandoned")
        or session.get("url_consumed")
        or request.get("_urlSeal") is not _URL_SEAL
        or request.get("sessionId") != session.get("id")
        or request.get("processId") != _PROCESS_ID
    ):
        raise UploadError("upload URL response was not bound to this request")
    body = _synthetic_payload(payload, request, "b2_get_upload_url")
    if request.get("headers", {}).get("Authorization") != account_token(session["upload"], "upload"):
        raise UploadError("upload key was not the authorized workflow key")
    expected = validate_api_url(session["upload"].get("apiUrl")) + "/b2api/v4/b2_get_upload_url?bucketId=" + urllib.parse.quote(BUCKET_ID, safe="")
    if request.get("url") != expected:
        raise UploadError("upload URL response was not bound to this request")
    if not isinstance(body, dict):
        raise UploadError("upload URL response was malformed")
    if body.get("bucketId") != BUCKET_ID:
        raise UploadError("upload URL bucket did not match")
    replacement = request.get("replacement")
    if replacement is not None and (
        not isinstance(replacement, dict)
        or replacement.get("sessionId") != session.get("id")
        or replacement.get("processId") != _PROCESS_ID
    ):
        raise UploadError("replacement upload was not authorized for this part")
    issuance = secrets.token_hex(16)
    snapshot = {
        "bucketId": BUCKET_ID,
        "uploadUrl": validate_upload_url(body.get("uploadUrl")),
        "authorizationToken": require_token(body.get("authorizationToken"), "upload authorization token"),
        "tokenKind": "upload",
        "processId": _PROCESS_ID,
        "sessionId": session["id"],
        "issuanceId": issuance,
        "_uploadSeal": _UPLOAD_SEAL,
        "boundFilename": None if replacement is None else replacement.get("filename"),
        "boundObjectName": None if replacement is None else replacement.get("objectName"),
        "boundRecord": None if replacement is None else replacement.get("record"),
        "recoveryEpoch": None if replacement is None else replacement.get("epoch"),
        "approved": None if replacement is None else replacement.get("approved"),
        "retired": False,
    }
    context = SecretContext(dict(snapshot), snapshot)
    session["url_consumed"] = True
    session["upload_context"] = context
    return context


def remote_sha256_status():
    """Listing SHA-1 does not prove the stored bytes match the local SHA-256."""
    return REMOTE_SHA256_STATUS


def begin_recovery_listing(filename, read_payload):
    """Open a new listing generation with a newly validated read key.

    A process restart does not restore this state. The initial preflight still
    rejects any existing object, so a new process cannot resume a partial
    archive through open_upload_session.
    """
    session = _require_session()
    epoch = begin_fresh_listing(filename)
    auth = validate_authorization(read_payload, "read")
    account_token(auth, "read")
    if auth is session.get("read"):
        raise UploadError("listing request was not bound to the validated read authorization")
    if auth.get("accountId") != session["read"].get("accountId"):
        raise UploadError("account identity did not match")
    session["recovery"] = {
        "filename": filename,
        "epoch": epoch,
        "read": auth,
        "bound": [],
        "outstanding": None,
        "next_start": None,
        "final": False,
        "versions": [],
    }
    return epoch


def issue_recovery_request():
    """Issue the next recovery list request from the revalidated read key."""
    session = _require_session()
    recovery = session.get("recovery")
    if not isinstance(recovery, dict):
        raise AmbiguousOutcome(
            "a fresh listing after the ambiguous upload is required; no retry"
        )
    if recovery.get("outstanding") is not None:
        raise UploadError("listing exchange was not bound to this session")
    if recovery.get("final"):
        raise UploadError("listing was already complete")
    request = build_list_request(recovery["read"], recovery.get("next_start"))
    request["listingEpoch"] = recovery["epoch"]
    recovery["outstanding"] = request
    return request


def accept_recovery_response(request, response):
    """Bind one synthetic recovery fixture to the request for this generation."""
    session = _require_session()
    recovery = session.get("recovery")
    if not isinstance(recovery, dict) or request is not recovery.get("outstanding"):
        raise UploadError("listing exchange was not bound to this session")
    if request.get("listingEpoch") != recovery.get("epoch"):
        raise AmbiguousOutcome("a stale listing cannot authorize another upload; no retry")
    payload = _synthetic_payload(response, request, "b2_list_file_versions")
    recovery["bound"].append({"request": request, "response": payload})
    recovery["outstanding"] = None
    try:
        versions = validate_listing(recovery["bound"], require_final=False)
    except UploadError as exc:
        recovery["bound"].pop()
        recovery["outstanding"] = request
        reason = exc.args[0] if exc.args else ""
        if "repeated" in reason:
            raise AmbiguousOutcome(
                "a repeated continuation cannot authorize another upload; no retry"
            ) from None
        raise
    _files, token = continuation(payload)
    if token is None:
        recovery["final"] = True
        recovery["next_start"] = None
    else:
        recovery["final"] = False
        recovery["next_start"] = token
    recovery["versions"] = versions
    return versions


def _version_matches(entry, record, sha1, approved):
    if entry.get("action") != "upload" or entry.get("bucketId") != BUCKET_ID:
        raise UploadError("an unexpected object version was found")
    try:
        listed = parse_content_length(entry.get("contentLength"))
    except UploadError:
        raise UploadError("object size was malformed") from None
    if listed != record["bytes"] or entry.get("contentSha1") != sha1:
        raise UploadError("an unexpected object version was found")
    inspect_retention(entry, approved)
    return True


def _recovery_namespace(versions):
    """Reject any observed name that is not one of the 65 manifest object names.

    The comparison is the set of names in the listing against the manifest
    namespace. Walking only the expected filenames would miss an extra name.
    """
    expected = {object_name(name) for name in expected_names()}
    observed = []
    for entry in versions:
        if not isinstance(entry, dict):
            raise UploadError("file version list was malformed")
        action = entry.get("action")
        if action != "upload":
            raise UploadError("an unexpected object version was found")
        name = entry.get("fileName")
        file_id = entry.get("fileId")
        if not isinstance(name, str) or name == "" or not isinstance(file_id, str) or file_id == "":
            raise UploadError("file version list was malformed")
        if "contentLength" not in entry or "contentSha1" not in entry or "bucketId" not in entry:
            raise UploadError("file version list was malformed")
        observed.append(name)
    observed_set = set(observed)
    if len(observed) != len(observed_set):
        raise UploadError("an unexpected object version was found")
    if observed_set.difference(expected):
        raise UploadError("listing contained an object outside the archive namespace")
    return observed_set


def assess_recovery(filename, approved):
    """Classify one filename from the recovery listing started after ambiguity.

    Zero versions permits a future replacement URL. One matching upload version
    is marked present and is not uploaded again. Every other shape stops.
    A listing captured before the ambiguous outcome is not consulted.
    """
    session = _require_session()
    if filename not in set(expected_names()):
        raise UploadError("part filename was not one of the 65 archive parts")
    recovery = session.get("recovery")
    state = _RETRY.get(filename)
    if (
        not isinstance(recovery, dict)
        or recovery.get("filename") != filename
        or not state
        or not state.get("needs_fresh")
        or state.get("epoch") != recovery.get("epoch")
    ):
        raise AmbiguousOutcome(
            "a fresh listing after the ambiguous upload is required; no retry"
        )
    if not recovery.get("final") or recovery.get("outstanding") is not None:
        raise AmbiguousOutcome(
            "a completed prefix listing is required before another upload; no retry"
        )
    versions = validate_listing(recovery["bound"])
    _recovery_namespace(versions)
    grouped = {}
    for entry in versions:
        grouped.setdefault(entry.get("fileName"), []).append(entry)
    for entries in grouped.values():
        if len(entries) != 1:
            raise UploadError("an unexpected object version was found")
    records = {item["filename"]: item for item in session["records"]}
    for name, record in records.items():
        entries = grouped.get(object_name(name), [])
        if name == filename:
            continue
        known = name in session["uploaded"] or name in session["satisfied"]
        if known:
            if len(entries) != 1:
                raise UploadError("an unexpected object version was found")
            _version_matches(entries[0], record, session["known_sha1"][name], approved)
        elif entries:
            raise UploadError("an unexpected object version was found")
    found = grouped.get(object_name(filename), [])
    if not found:
        record = records[filename]
        state["needs_fresh"] = False
        state["listing_open"] = None
        session["recovery"] = None
        session["replacement"] = {
            "filename": filename,
            "objectName": object_name(filename),
            "record": _record_identity(record),
            "epoch": state["epoch"],
            "approved": approved,
            "processId": _PROCESS_ID,
            "sessionId": session["id"],
        }
        return "absent"
    sha1 = state.get("expected_sha1")
    if not isinstance(sha1, str):
        raise UploadError("an unexpected object version was found")
    _version_matches(found[0], records[filename], sha1, approved)
    session["satisfied"].add(filename)
    session["known_sha1"][filename] = sha1
    file_id = found[0].get("fileId")
    if isinstance(file_id, str):
        session["known_file_id"][filename] = file_id
    state["needs_fresh"] = False
    state["listing_open"] = None
    session["recovery"] = None
    return "present"


def parse_content_length(value):
    """Return a content length from an upload response or a file-version listing.

    A JSON integer and a canonical ASCII decimal string are accepted. The
    supported range is 0 through 2**63-1. Unicode digits are not ASCII.
    Booleans, floats, blank strings, leading zeros other than "0", signs,
    and other non-decimal text are rejected.
    """
    if type(value) is int:
        number = value
    elif type(value) is str:
        if not _ascii_decimal(value):
            raise UploadError("object size was malformed")
        if value == "0":
            number = 0
        elif value[0] == "0" or len(value) > 19:
            raise UploadError("object size was malformed")
        else:
            number = _decimal_int(value)
    else:
        raise UploadError("object size was malformed")
    if number < 0 or number > MAX_CONTENT_LENGTH:
        raise UploadError("object size was malformed")
    return number


def parse_upload_response(payload, size, sha1, filename):
    if not isinstance(payload, dict):
        raise AmbiguousOutcome("upload response was malformed; no retry")
    file_id = payload.get("fileId")
    if not isinstance(file_id, str) or file_id == "":
        raise AmbiguousOutcome("upload response was malformed; no retry")
    name = payload.get("fileName")
    if not isinstance(name, str) or name != object_name(filename):
        raise AmbiguousOutcome("upload response did not match the object name; no retry")
    try:
        length = parse_content_length(payload.get("contentLength"))
    except UploadError:
        raise AmbiguousOutcome("upload response was malformed; no retry") from None
    if length != size:
        raise AmbiguousOutcome("upload response size did not match; no retry")
    digest = payload.get("contentSha1")
    if not isinstance(digest, str) or digest != sha1:
        raise AmbiguousOutcome("upload response SHA-1 did not match; no retry")
    if payload.get("action") != "upload":
        raise AmbiguousOutcome("upload response action was not upload; no retry")
    return file_id


def continuation(payload):
    if not isinstance(payload, dict) or set(payload) != {"files", "nextFileName", "nextFileId"}:
        raise UploadError("file version list was malformed")
    files = payload.get("files")
    if not isinstance(files, list) or any(not isinstance(item, dict) for item in files):
        raise UploadError("file version list was malformed")
    next_name = payload.get("nextFileName")
    next_id = payload.get("nextFileId")
    if next_name is None and next_id is None:
        return files, None
    if not isinstance(next_name, str) or next_name == "" or not isinstance(next_id, str) or next_id == "":
        raise UploadError("pagination continuation was malformed")
    if not files:
        raise UploadError("pagination returned no files with a continuation token")
    return files, (next_name, next_id)


def _start_pair(body):
    has_name = "startFileName" in body
    has_id = "startFileId" in body
    if has_name != has_id:
        raise UploadError("pagination continuation was malformed")
    if not has_name:
        return None
    name = body["startFileName"]
    file_id = body["startFileId"]
    if not isinstance(name, str) or name == "" or not isinstance(file_id, str) or file_id == "":
        raise UploadError("pagination continuation was malformed")
    return name, file_id


def _listed_entries(files, seen_ids):
    """Keep every version of a name. Duplicate file IDs are malformed.

    b2_list_file_versions can return more than one version of the same file
    name. A repeated name is not itself a malformed entry. The initial
    preflight rejects every version and hide marker. Post-upload verification
    requires exactly one upload version for each expected name.
    """
    accepted = []
    for entry in files:
        action = entry.get("action")
        if not isinstance(action, str) or action not in {"upload", "hide", "folder", "start"}:
            raise UploadError("file action was not a documented list action")
        name = entry.get("fileName")
        if not isinstance(name, str) or name == "":
            raise UploadError("file version list was malformed")
        if not name.startswith(OBJECT_PREFIX):
            raise UploadError("listing contained an object outside the archive prefix")
        file_id = entry.get("fileId")
        if action != "folder":
            if not isinstance(file_id, str) or file_id == "" or file_id in seen_ids:
                raise UploadError("file id was duplicated or malformed")
            seen_ids.add(file_id)
        accepted.append(entry)
    return accepted


def collect_versions(pages):
    seen_tokens = set()
    versions = []
    seen_ids = set()
    for page in pages:
        files, token = continuation(page)
        if token is not None:
            if token in seen_tokens:
                raise UploadError("pagination continuation was repeated")
            seen_tokens.add(token)
        versions.extend(_listed_entries(files, seen_ids))
    return versions


def validate_listing(exchanges, require_final=True):
    """Prove a b2_list_file_versions chain reached a final page.

    Each next request must use the previous page's nextFileName and nextFileId.
    The last page must return both continuation fields as null. An unfinished
    chain is not an empty prefix.
    """
    if not isinstance(exchanges, list) or not exchanges:
        raise UploadError("listing was incomplete")
    session = _SESSION
    if not isinstance(session, dict) or session.get("seal") is not _SESSION_SEAL:
        raise UploadError("listing request was not bound to the validated read authorization")
    allowed_ids = {id(session.get("read"))}
    recovery = session.get("recovery")
    if isinstance(recovery, dict):
        allowed_ids.add(id(recovery.get("read")))
    seen_tokens = set()
    used_starts = set()
    seen_ids = set()
    versions = []
    previous = None
    for index, exchange in enumerate(exchanges):
        if not isinstance(exchange, dict) or set(exchange) != {"request", "response"}:
            raise UploadError("listing was malformed")
        request = exchange["request"]
        if type(request) is not ApiRequest or request.get("_listSeal") is not _LIST_SEAL:
            raise UploadError("listing request was not bound to the validated read authorization")
        if (
            request.get("operation") != "b2_list_file_versions"
            or request.get("keyRole") != "read"
            or request.get("method") != "POST"
        ):
            raise UploadError("upload key was used for a listing operation")
        if request.get("sessionId") != session.get("id") or request.get("readAuthId") not in allowed_ids:
            raise UploadError("listing request was not bound to the validated read authorization")
        if request.get("readAuthId") == id(session.get("read")):
            bound_auth = session.get("read")
        elif isinstance(recovery, dict) and request.get("readAuthId") == id(recovery.get("read")):
            bound_auth = recovery.get("read")
        else:
            raise UploadError("listing request was not bound to the validated read authorization")
        url = request.get("url")
        if not isinstance(url, str):
            raise UploadError("listing was malformed")
        parts = urllib.parse.urlsplit(url)
        if parts.path != "/b2api/v4/b2_list_file_versions" or parts.query or parts.fragment:
            raise UploadError("listing was malformed")
        validate_api_url(urllib.parse.urlunsplit((parts.scheme, parts.netloc, "", "", "")))
        expected_url = validate_api_url(bound_auth.get("apiUrl")) + "/b2api/v4/b2_list_file_versions"
        if url != expected_url:
            raise UploadError("listing request was not bound to the validated read authorization")
        headers = request.get("headers")
        if not isinstance(headers, dict):
            raise UploadError("account authorization token was missing")
        require_token(headers.get("Authorization"), "account authorization token")
        if headers.get("Authorization") != bound_auth.get("authorizationToken"):
            raise UploadError("listing request was not bound to the validated read authorization")
        if headers.get("Content-Type") != "application/json":
            raise UploadError("listing content type was malformed")
        if set(headers) != {"Authorization", "Content-Type"}:
            raise UploadError("listing headers were not the allowed set")
        if request.get("processId") != _PROCESS_ID:
            raise UploadError("listing was not created in this process")
        body = request.get("body")
        if not isinstance(body, dict) or body.get("bucketId") != BUCKET_ID or body.get("prefix") != OBJECT_PREFIX:
            raise UploadError("listing prefix was not the archive prefix")
        if body.get("maxFileCount") != 1000:
            raise UploadError("listing was malformed")
        start = _start_pair(body)
        allowed_body = {"bucketId", "maxFileCount", "prefix"}
        if start is not None:
            allowed_body = {"bucketId", "maxFileCount", "prefix", "startFileName", "startFileId"}
        if set(body) != allowed_body:
            raise UploadError("listing body was not the allowed set")
        if index == 0:
            if start is not None:
                raise UploadError("pagination continuation was malformed")
        else:
            if previous is None or start != previous:
                raise UploadError("pagination continuation did not match the previous page")
            if start in used_starts:
                raise UploadError("pagination continuation was repeated")
            used_starts.add(start)
        files, token = continuation(exchange["response"])
        if token is not None:
            if token in seen_tokens:
                raise UploadError("pagination continuation was repeated")
            seen_tokens.add(token)
        previous = token
        versions.extend(_listed_entries(files, seen_ids))
    if require_final and previous is not None:
        raise UploadError("listing was incomplete")
    return versions


def inspect_retention(entry, approved):
    retention = entry.get("fileRetention")
    if not isinstance(retention, dict) or set(retention) != {"isClientAuthorizedToRead", "value"}:
        raise UploadError("fileRetention was missing or malformed")
    if retention.get("isClientAuthorizedToRead") is not True:
        raise UploadError("fileRetention was not readable")
    value = retention.get("value")
    if not isinstance(value, dict) or set(value) != {"mode", "retainUntilTimestamp"}:
        raise UploadError("per-object retention was missing")
    if value.get("mode") != "compliance":
        raise UploadError("retention mode was not compliance")
    timestamp = require_timestamp(value.get("retainUntilTimestamp"))
    if approved is None:
        raise PolicyError(UNAPPROVED_THRESHOLD)
    if timestamp < approved:
        raise UploadError("retainUntilTimestamp is below the approved threshold")
    return timestamp


def bind_local_measurement(filename, measured):
    """Store a SHA-1 only when the measurement matches the session manifest.

    measured is the (size, sha256, sha1) tuple from hash_stream or hash_bytes.
    A separate caller-supplied SHA-1 map is not accepted later.
    """
    session = _require_session()
    if filename not in set(expected_names()):
        raise UploadError("part filename was not one of the 65 archive parts")
    if not isinstance(measured, tuple) or len(measured) != 3:
        raise UploadError("part bytes did not match the upload manifest")
    size, digest, sha1 = measured
    record = None
    for item in session["records"]:
        if item["filename"] == filename:
            record = item
            break
    if record is None or size != record["bytes"] or digest != record["sha256"]:
        raise UploadError("part bytes did not match the upload manifest")
    if not isinstance(sha1, str) or SHA1_TEXT.fullmatch(sha1) is None:
        raise UploadError("content SHA-1 was malformed")
    current = session["known_sha1"].get(filename)
    if current is not None and current != sha1:
        raise UploadError("object SHA-1 was not bound to the session measurement")
    session["known_sha1"][filename] = sha1
    return sha1


def verify_versions(exchanges, records, sha1_by_name, approved):
    """Verify the active session's 65 records. Caller SHA-1 maps are not used.

    sha1_by_name is ignored. The comparison uses SHA-1 values stored by
    bind_local_measurement or by a successful upload_one in this session.
    """
    session = _require_session()
    require_session_records(records)
    del sha1_by_name
    versions = validate_listing(exchanges)
    if not versions:
        raise UploadError(EMPTY_VERIFICATION)
    if any(entry.get("action") != "upload" for entry in versions):
        raise UploadError("an unexpected object version was found")
    for entry in versions:
        try:
            parse_content_length(entry.get("contentLength"))
        except UploadError:
            raise UploadError("object size was malformed") from None
        inspect_retention(entry, approved)
    observed = _recovery_namespace(versions)
    expected_names_set = {object_name(item["filename"]) for item in session["records"]}
    if observed != expected_names_set:
        raise UploadError("object names did not match the archive parts")
    names = [entry.get("fileName") for entry in versions]
    expected_order = [object_name(item["filename"]) for item in session["records"]]
    if names != expected_order:
        raise UploadError("object names did not match the archive parts")
    by_name = {entry.get("fileName"): entry for entry in versions}
    for record in session["records"]:
        name = object_name(record["filename"])
        entry = by_name[name]
        if entry.get("bucketId") != BUCKET_ID:
            raise UploadError("object bucket did not match")
        listed_length = parse_content_length(entry.get("contentLength"))
        if listed_length != record["bytes"]:
            raise UploadError("object size did not match the upload manifest")
        bound = session["known_sha1"].get(record["filename"])
        if not isinstance(bound, str):
            raise UploadError("object SHA-1 was not bound to the session measurement")
        if entry.get("contentSha1") != bound:
            raise UploadError("object SHA-1 did not match the uploaded part")
    return len(session["records"])


def read_clock(clock):
    if not callable(clock):
        raise UploadError("retention clock was missing")
    now_ms = clock()
    if isinstance(now_ms, bool) or not isinstance(now_ms, int):
        raise UploadError("retention clock was malformed")
    return now_ms


def require_future_retention(timestamp, now_ms):
    """Reject an approved timestamp that is no longer in the future. Do not replace it."""
    if isinstance(now_ms, bool) or not isinstance(now_ms, int):
        raise UploadError("retention clock was malformed")
    if timestamp <= now_ms:
        raise UploadError("approved retention timestamp is not in the future")
    return timestamp


def build_upload_request(upload_context, filename, size, sha1, timestamp, approved, stream, now_ms):
    """Point one upload at an already-open stream. Do not copy the file into the request.

    A future adapter must send stream.read(CHUNK_BYTES) as the raw body, using
    the upload URL token in Authorization. The account token is not valid here.
    This function does not read the stream or open a socket.
    """
    if not isinstance(upload_context, dict) or upload_context.get("tokenKind") != "upload":
        raise UploadError("account authorization token was used for b2_upload_file")
    token = require_token(upload_context.get("authorizationToken"), "upload authorization token")
    if not hasattr(stream, "read") or not hasattr(stream, "seek"):
        raise UploadError("upload request has no verified file stream")
    validate_retention("compliance", timestamp, approved)
    require_future_retention(timestamp, now_ms)
    headers = dict(build_upload_headers(filename, size, sha1, "compliance", timestamp, approved))
    headers["Authorization"] = token
    require_upload_headers(headers)
    request = ApiRequest({
        "operation": "b2_upload_file",
        "keyRole": "upload",
        "method": "POST",
        "url": validate_upload_url(upload_context.get("uploadUrl")),
        "headers": headers,
        "contentLength": size,
        "stream": stream,
    })
    if "body" in request or any(isinstance(value, (bytes, bytearray)) for value in request.values()):
        raise UploadError("upload request retained file bytes")
    if request["stream"] is not stream:
        raise UploadError("upload request did not keep the verified file stream")
    assert_key_separation(request)
    return request


def bound_response(payload):
    if payload is None:
        raise AmbiguousOutcome("upload response was malformed; no retry")
    return payload


def _issued_upload(context, session):
    """Return the issuance snapshot after rejecting mutation, reuse, and stale sessions."""
    if type(context) is not SecretContext:
        raise UploadError("upload URL context was not issued by validation")
    issued = getattr(context, "_issued", None)
    if not isinstance(issued, dict) or issued.get("_uploadSeal") is not _UPLOAD_SEAL:
        raise UploadError("upload URL context was not issued by validation")
    if issued.get("processId") != _PROCESS_ID or issued.get("sessionId") != session.get("id"):
        raise UploadError("stale upload URL was rejected")
    if issued.get("retired") or context.get("retired"):
        raise AmbiguousOutcome("retired upload URL cannot be reused; no retry")
    protected = (
        "uploadUrl",
        "authorizationToken",
        "bucketId",
        "processId",
        "sessionId",
        "issuanceId",
        "boundFilename",
        "boundObjectName",
        "boundRecord",
        "recoveryEpoch",
        "approved",
    )
    for key in protected:
        if context.get(key) != issued.get(key):
            raise UploadError("upload URL context was modified after it was issued")
    if issued.get("uploadUrl") is None or issued.get("authorizationToken") is None:
        raise AmbiguousOutcome("retired upload URL cannot be reused; no retry")
    return issued


def _next_pending_filename(session):
    """Parts upload in manifest order. A later part cannot skip an earlier one."""
    for record in session["records"]:
        name = record["filename"]
        if name not in session["uploaded"] and name not in session["satisfied"]:
            return name
    raise UploadError("part was already uploaded")


def _retire_after_send(upload_context, filename, sha1, size):
    _retire_upload_endpoint(upload_context, filename)
    state = _RETRY.get(filename)
    if isinstance(state, dict):
        if isinstance(sha1, str):
            state["expected_sha1"] = sha1
        if type(size) is int:
            state["expected_size"] = size


def upload_one(transport, upload_context, directory, record, approved, opener=None, clock=None):
    """Rehash one open part, then propose that same stream. Close it once.

    There is no second path open after hashing. The disabled transport is
    called at most once and is not retried. Once transport.upload has been
    called, every exception is ambiguous unless this module's Transport proves
    it refused before sending. An ambiguous outcome retires the upload URL.
    """
    session = _require_session()
    record = require_session_record(record)
    filename = record["filename"]
    issued = _issued_upload(upload_context, session)
    if upload_context is not session.get("upload_context"):
        raise UploadError("upload URL context was not issued by validation")
    if issued.get("boundFilename") is not None:
        if filename != issued.get("boundFilename") or object_name(filename) != issued.get("boundObjectName"):
            raise UploadError("replacement upload was not authorized for this part")
        if issued.get("boundRecord") != _record_identity(record):
            raise UploadError("upload records did not match the session manifest")
        state = _RETRY.get(filename)
        if not isinstance(state, dict) or state.get("epoch") != issued.get("recoveryEpoch"):
            raise UploadError("stale recovery epoch was rejected")
        if issued.get("approved") != approved:
            raise UploadError("retention timestamp was not the approved recovery threshold")
    else:
        pending = _next_pending_filename(session)
        if filename != pending:
            raise UploadError("part order did not match the session manifest")
    state = _RETRY.get(filename)
    if state and state.get("needs_fresh"):
        raise AmbiguousOutcome(
            "a fresh listing after the ambiguous upload is required; no retry"
        )
    if opener is None:
        opener = open_verified_part
    opened = opener(directory, filename)
    try:
        gate_file(opened.attributes, opened.file_type)
        before = source_identity(opened)
        sha1 = confirm_part(record, hash_stream(opened.read))
        opened.seek(0)
        if source_identity(opened) != before:
            raise UploadError("part changed after it was hashed")
        validate_retention("compliance", approved, approved)
        now_ms = read_clock(clock)
        require_future_retention(approved, now_ms)
        request = build_upload_request(
            upload_context, filename, record["bytes"], sha1, approved, approved, opened, now_ms
        )
        if request.get("stream") is not opened:
            raise UploadError("upload request did not keep the verified file stream")
        try:
            payload = transport.upload(request)
        except urllib.error.HTTPError as exc:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            if exc.fp is not None:
                try:
                    exc.fp.close()
                except Exception:
                    pass
            if 300 <= exc.code <= 399:
                raise AmbiguousOutcome("redirect was rejected; no retry") from None
            raise AmbiguousOutcome("upload HTTP status was ambiguous; no retry") from None
        except urllib.error.URLError:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            raise AmbiguousOutcome(
                "upload connection failed after the request was started; no retry"
            ) from None
        except OSError:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            raise AmbiguousOutcome(
                "upload connection failed after the request was started; no retry"
            ) from None
        except AmbiguousOutcome:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            raise
        except UploadError as exc:
            if type(transport) is Transport and exc.args == ("live upload is not authorized",):
                raise
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            if exc.args and "redirect" in exc.args[0]:
                raise AmbiguousOutcome("redirect was rejected; no retry") from None
            raise AmbiguousOutcome("upload outcome was ambiguous; no retry") from None
        except Exception:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            raise AmbiguousOutcome("upload outcome was ambiguous; no retry") from None
        try:
            file_id = parse_upload_response(bound_response(payload), record["bytes"], sha1, filename)
        except AmbiguousOutcome:
            _retire_after_send(upload_context, filename, sha1, record["bytes"])
            raise
        session["uploaded"][filename] = file_id
        session["known_sha1"][filename] = sha1
        session["known_file_id"][filename] = file_id
        return file_id
    finally:
        opened.close()


def upload_all(transport, upload_context, directory, records, approved, opener=None, clock=None):
    """Open and hash one session part at a time. Stop on the first failure.

    records must be the session manifest in order. A part already classified
    as present is not uploaded again.
    """
    session = _require_session()
    require_session_records(records)
    done = []
    for record in session["records"]:
        if record["filename"] in session["satisfied"]:
            done.append(session["known_file_id"].get(record["filename"], "present"))
            continue
        try:
            done.append(upload_one(transport, upload_context, directory, record, approved, opener, clock))
        except Exception as exc:
            raise UploadError(
                "upload stopped after "
                + str(len(done))
                + " parts; the archive upload is not complete"
            ) from exc
    return done


class RejectRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Stop a redirect without disclosing the target URL.

        Raising AmbiguousOutcome lets upload_one retire the upload URL.
        UploadError would leave that URL usable.
        """
        if fp is not None:
            fp.close()
        raise AmbiguousOutcome("redirect was rejected; no retry")


class Transport:
    """Explicit TLS and no redirects. execute() does not construct or use this."""

    def __init__(self):
        self.ssl_context = ssl.create_default_context()
        self.timeout = 30
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=self.ssl_context),
            RejectRedirectHandler,
        )

    def upload(self, request):
        """Refuse a live upload. A future adapter would stream request["stream"].

        That adapter is not implemented. This method does not read the stream,
        open a socket, or retry.
        """
        raise UploadError("live upload is not authorized")


def planned_operations(part_count):
    operations = ["b2_authorize_account", "b2_list_file_versions", "b2_authorize_account", "b2_get_upload_url"]
    operations.extend(["b2_upload_file"] * part_count)
    if any(operation not in ALLOWED_OPERATIONS for operation in operations):
        raise UploadError("plan contained an operation that is not allowed")
    return operations


def execute(argv=None):
    """Refuse a live upload. Arguments cannot enable it, and import does not call it."""
    print(MISSING_RETENTION_DECISION)
    print(REMOTE_SHA256_STATUS)
    print("live upload is not authorized")
    return 2


if __name__ == "__main__":
    raise SystemExit(execute())
