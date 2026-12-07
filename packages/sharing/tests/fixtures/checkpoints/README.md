# Checkpoint interoperability fixtures

`python-hs256.json` contains a deterministic public test key and a Rolebook compact JWS generated independently with Python's standard-library `json`, `base64`, `hmac`, and `hashlib`. Its literal payload uses BMP property names, integer numbers and compact sorted UTF-8 JSON, which produce the RFC 8785 canonical bytes for this fixture. It contains Unicode identifiers and a signed 64-bit revision beyond JavaScript's safe integer range. These values are test data, never deployment keys.

The codec test also verifies the published HS256 compact JWS and key from [RFC 7515 Appendix A.1](https://www.rfc-editor.org/rfc/rfc7515.html#appendix-A.1) directly with JOSE. That published payload is intentionally not accepted as a Rolebook checkpoint. RFC 8785 section 3.2.3 ordering and section 3.2.2.3 number examples separately verify the canonicalization dependency.
