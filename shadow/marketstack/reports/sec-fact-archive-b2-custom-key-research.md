# Custom application key for the retention read

Research only. No application key was created, changed, or deleted. `.env.local` was not opened. No Backblaze API request was sent, and the S3 endpoint was not contacted.

## Result

The web console cannot select `listBuckets` and `readBucketRetentions` by themselves. The Native API can. The operation is `b2_create_key`, version 4. This research does not authorize running it.

## Documentation

| Page | URL | Page date |
| --- | --- | --- |
| Create and manage app keys | https://www.backblaze.com/docs/cloud-storage-create-and-manage-app-keys | Updated 2024-10-24. Retrieved 2026-12-05. |
| `b2_create_key` | https://www.backblaze.com/apidocs/b2-create-key | v4 note dated 2025-04-24. Retrieved 2026-12-05. |
| Application key capabilities | https://www.backblaze.com/docs/cloud-storage-application-key-capabilities | Updated 2025-10-08. Retrieved 2026-12-05. |

## Console

The documented console form has three access types: **Read and Write**, **Read Only**, and **Write Only**. It does not list individual capability names. Choosing one bucket also offers **Allow List All Bucket Names**. The page says that option is required for `b2_list_buckets`. The capabilities page says the opposite about the names: `listBuckets` is the capability for `b2_list_buckets`, and `listAllBucketNames` lists every bucket name through the S3 List Buckets call. Do not select **Allow List All Bucket Names** for this key. The console path is how a key becomes broader than these two capabilities. It is not the method for this key.

## API

`POST /b2api/v4/b2_create_key` creates a key. The caller must already have `writeKeys`. The capabilities page says `writeKeys` does not restrict what the new key can do, and that enabling `writeKeys` grants full access to the account. The new key must not include `writeKeys`. The master application key is the documented key that has full access. Generating a new master key invalidates the previous one. Do not click **Generate New Master Application Key** if the current master key is already stored.

Required body fields are `accountId`, `capabilities`, and `keyName`. `capabilities` is an array of the exact names. Both `listBuckets` and `readBucketRetentions` are in the published enum. `listBuckets` lists one bucket when `bucketId` is supplied. `readBucketRetentions` is what makes `fileLockConfiguration` readable on that response. Without it, the lock value is null.

`bucketIds` is an array. The v4 note says the singular `bucketId` field was removed. Restrict this key with a one-element array containing `cf197e4966354449ac280b14`. The published curl sample shows `bucketIds` as one string. That sample does not match the schema, which says the field is an array. Do not copy the sample.

`namePrefix` is optional. Omit it. The key then has no file-name prefix. `validDurationInSeconds` is optional. Omit it so the key does not expire. If it is sent, it must be a positive integer below 1,000 days, which is 86,400,000 seconds. Do not send zero.

The response field `applicationKey` is the secret. The schema says this is the only time it is returned, and that listing keys does not return it. `applicationKeyId` remains visible. Deleting a key cannot be undone.

Placeholder body, with no real account id or secret:

```json
{
  "accountId": "ACCOUNT_ID",
  "capabilities": ["listBuckets", "readBucketRetentions"],
  "keyName": "assetscore-sec-archive-bucket-read",
  "bucketIds": ["cf197e4966354449ac280b14"]
}
```

After creation, the response `capabilities` and `bucketIds` are the check that the key is exactly those two capabilities and that one bucket. A different list means the key is not the one this read is written to accept.

## Storing the secret

Put `applicationKeyId` and `applicationKey` in a password manager, or in `.env.local`, which Git already ignores through `.env*`. Do not put them in source, a report, a screenshot, or a command line. A curl command with the master token or the new secret is saved in shell history. Prefer a POST body that is not echoed. This task does not authorize creating the key or writing the secret.

## Limits

The console cannot express this capability pair. Creating the key requires a caller with `writeKeys`, which is full account access for that caller. The new key must not receive that capability. The console sentence about **Allow List All Bucket Names** and `b2_list_buckets` conflicts with the capabilities page. `listAllBucketNames` stays off. Whether this exact key can return `fileLockConfiguration` for `cf197e4966354449ac280b14` is the documented shape, and it has not been called. No bucket setting was changed. No upload is authorized. External archive durability remains NO-GO.
