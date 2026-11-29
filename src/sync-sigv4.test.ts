import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex, signV4 } from "./sync-sigv4.ts";

const EMPTY = sha256Hex("");

test("SigV4: AWS test-suite vector get-vanilla", () => {
  const out = signV4({
    method: "GET", url: "https://example.amazonaws.com/", headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" }, payloadHash: EMPTY,
    accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service", now: new Date("2015-08-30T12:36:00Z"),
  });
  assert.equal(out.signature, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  assert.equal(out.authorization, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
});

test("SigV4: AWS S3 documentation example, GET Object with Range", () => {
  const out = signV4({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": EMPTY, "x-amz-date": "20130524T000000Z" }, payloadHash: EMPTY,
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3", now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.equal(out.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
});

test("SigV4: AWS S3 documentation example, GET Bucket (List Objects), query sorting", () => {
  const out = signV4({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J",
    headers: { host: "examplebucket.s3.amazonaws.com", "x-amz-content-sha256": EMPTY, "x-amz-date": "20130524T000000Z" }, payloadHash: EMPTY,
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3", now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.equal(out.signature, "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
});
