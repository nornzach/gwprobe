#!/bin/sh
# 刷新官方机器可读 spec。之后运行：gwprobe spec-diff / spec-gen
set -e
cd "$(dirname "$0")"
curl -sfL https://raw.githubusercontent.com/openai/openai-openapi/manual_spec/openapi.yaml -o openai.yaml
curl -sfL 'https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta' -o gemini.json
rm -rf anthropic-sdk-types && mkdir -p anthropic-sdk-types
curl -sfL https://codeload.github.com/anthropics/anthropic-sdk-python/tar.gz/refs/heads/main | tar xz -C anthropic-sdk-types --strip-components=4 --include='*/src/anthropic/types/*' 
rm -rf openai-sdk-types && mkdir -p /tmp/gwprobe-oai-sdk && curl -sfL https://codeload.github.com/openai/openai-python/tar.gz/refs/heads/main | tar xz -C /tmp/gwprobe-oai-sdk --strip-components=1 --include='*/src/openai/types/*'
T=/tmp/gwprobe-oai-sdk/src/openai/types
mkdir -p openai-sdk-types/shared_params openai-sdk-types/chat openai-sdk-types/responses
cp $T/*.py openai-sdk-types/; cp $T/shared_params/*.py openai-sdk-types/shared_params/; cp $T/chat/*.py openai-sdk-types/chat/; cp $T/responses/*.py openai-sdk-types/responses/
echo "done: $(wc -c < openai.yaml) bytes openai, $(wc -c < gemini.json) bytes gemini, $(ls anthropic-sdk-types | wc -l) anthropic type files"
