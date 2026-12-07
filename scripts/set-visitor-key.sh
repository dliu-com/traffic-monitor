#!/usr/bin/env bash
# Puts the visitor ID signing key in both places that use it:
#   SSM /traffic-monitor/visitor-key (SecureString), read by the content collector Lambda, and
#   the CloudFront KeyValueStore key "vid-key", read by the visitor function that signs dl_vid/dl_evid.
# The first run generates a random key. Later runs copy the SSM value to the KeyValueStore again; ROTATE=1 makes a
# new key, which turns every signed ID already issued into an unverifiable one (they are reissued on the next visit).
# The key is never printed or passed as a process argument: it goes through private temp files.
set -euo pipefail

REGION="${AWS_REGION:-eu-west-1}"
STACK="${STACK_NAME:-TrafficMonitor}"
NAME="${PARAMETER_PREFIX:-/traffic-monitor}/visitor-key"
dir="$(umask 077; mktemp -d)"
trap 'rm -rf "$dir"' EXIT

if [[ "${ROTATE:-}" != 1 ]] && aws ssm get-parameter --region "$REGION" --name "$NAME" --with-decryption \
    --query Parameter.Value --output text > "$dir/key" 2>/dev/null; then
  echo "Using the existing $NAME."
else
  node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))' > "$dir/key"
  NAME="$NAME" node -e '
    const value = require("fs").readFileSync(process.argv[1], "utf8").trim();
    process.stdout.write(JSON.stringify({ Name: process.env.NAME, Type: "SecureString", Value: value, Overwrite: true }));
  ' "$dir/key" > "$dir/ssm.json"
  aws ssm put-parameter --region "$REGION" --cli-input-json "file://$dir/ssm.json" >/dev/null
  echo "Saved a new $NAME (SecureString)."
fi

ARN="$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='VisitorKeyStoreArn'].OutputValue" --output text)"
[[ "$ARN" == arn:* ]] || { echo "No VisitorKeyStoreArn output: deploy the stack first." >&2; exit 1; }
ETAG="$(aws cloudfront-keyvaluestore describe-key-value-store --region us-east-1 --kvs-arn "$ARN" --query ETag --output text)"
ARN="$ARN" ETAG="$ETAG" node -e '
  const value = require("fs").readFileSync(process.argv[1], "utf8").trim();
  process.stdout.write(JSON.stringify({ KvsARN: process.env.ARN, Key: "vid-key", Value: value, IfMatch: process.env.ETAG }));
' "$dir/key" > "$dir/kvs.json"
aws cloudfront-keyvaluestore put-key --region us-east-1 --cli-input-json "file://$dir/kvs.json" >/dev/null
echo "Copied it to the KeyValueStore (key vid-key); CloudFront picks it up within seconds."
