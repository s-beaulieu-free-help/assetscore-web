# Archive provider

No account was created, no credential was stored, and no file was uploaded.

The archive is one 954 MB immutable Parquet set, about 12,975,582 rows, that must be downloaded again and checked before it counts as durable. A local disk is not that copy. Supabase Storage is not a fit: it is not configured, it sits on the same project as the database, and it was not found to offer an independent write-once lock.

List prices below are the public prices retrieved for this comparison. They are not a quote. At this size the storage bill is cents per month. The useful differences are immutability, versioning, and the cost of downloading the file again.

| | Backblaze B2 | Cloudflare R2 | Amazon S3 Standard |
| --- | --- | --- | --- |
| Storage | $6.95 per TB per 30 days. About $0.007 for 954 MB. | $0.015 per GB-month. About $0.014. | $0.023 per GB-month in US East. About $0.022. |
| Egress | Free up to three times the stored bytes, then $0.01 per GB. | No egress fee. | $0.09 per GB after the free tier. One full download is about $0.09. |
| Versioning | Yes. Previous uploads of the same name remain. | Not in the S3-compatible API. | Yes. Object Lock requires it. |
| Write-once lock | S3 Object Lock, governance and compliance modes. Compliance cannot be shortened until the retention date. | Bucket lock rules. Not the S3 Object Lock API. | S3 Object Lock, including compliance mode. |
| Encryption | Server-side encryption on the stored object. | Server-side encryption. | Server-side encryption, including keys held outside the bucket. |
| Access control | Application key scoped to one bucket. | Token scoped to the bucket. | IAM policy scoped to the bucket. |
| API | S3-compatible. | S3-compatible, with the lock and versioning gaps above. | S3. |
| Portability | The parts are ordinary Parquet. The S3 API is widely implemented. | Same files. Lock rules are Cloudflare-specific. | Same files. The API is the common baseline. |

## Recommendation

Use Backblaze B2 for this archive.

The file is small, it must not be overwritten, and the durability test is a full download. B2 keeps prior versions, can lock an object in compliance mode so the retention date cannot be shortened, and does not charge for the verification download at this size. The upload can be a normal S3-compatible client. It does not add a database or a query engine. The Parquet parts stay portable if the bucket is later copied elsewhere.

Amazon S3 is the alternative if the archive later needs the Object Lock assessment used for regulated records. That is more machinery than this company-facts archive needs. Cloudflare R2 is cheaper to download and does not provide the same versioning and S3 Object Lock behavior.

Nothing in this recommendation connects the project to B2.
