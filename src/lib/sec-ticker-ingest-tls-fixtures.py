#!/usr/bin/env python3
"""Generate local TLS fixtures for restricted ingest client tests."""

from __future__ import annotations

import datetime
import ipaddress
import json
import sys
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID


def write_key(path: Path, key: rsa.RSAPrivateKey) -> None:
    path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )


def write_cert(path: Path, cert: x509.Certificate) -> None:
    path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))


def make_ca(common_name: str) -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    return key, cert


def make_server(
    common_name: str,
    issuer_key: rsa.RSAPrivateKey,
    issuer_cert: x509.Certificate,
    dns_name: str,
) -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)]))
        .issuer_name(issuer_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.DNSName(dns_name), x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(issuer_key, hashes.SHA256())
    )
    return key, cert


def main() -> int:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    ca_key, ca_cert = make_ca("Test Ingest CA")
    other_key, other_cert = make_ca("Untrusted Ingest CA")
    server_key, server_cert = make_server("localhost", ca_key, ca_cert, "localhost")
    wrong_key, wrong_cert = make_server("wrong.example", ca_key, ca_cert, "wrong.example")
    untrusted_key, untrusted_cert = make_server("localhost", other_key, other_cert, "localhost")
    write_key(out / "ca.key", ca_key)
    write_cert(out / "ca.pem", ca_cert)
    write_cert(out / "untrusted-ca.pem", other_cert)
    write_key(out / "server.key", server_key)
    write_cert(out / "server.pem", server_cert)
    write_key(out / "wrong-host.key", wrong_key)
    write_cert(out / "wrong-host.pem", wrong_cert)
    write_key(out / "untrusted-server.key", untrusted_key)
    write_cert(out / "untrusted-server.pem", untrusted_cert)
    (out / "empty.pem").write_text("", encoding="utf-8")
    (out / "malformed.pem").write_text("not-a-certificate", encoding="utf-8")
    print(json.dumps({"ok": True, "dir": str(out)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
