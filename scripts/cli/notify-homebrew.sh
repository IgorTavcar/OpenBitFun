#!/usr/bin/env bash
set -euo pipefail
if [[ -z "${GH_TOKEN}" ]]; then
  if [[ -n "${TAP_REPOSITORY}" ]]; then
    echo "::error::HOMEBREW_TAP_DISPATCH_TOKEN is required for the configured tap."
    exit 1
  fi
  echo "Homebrew tap notification is not configured."
  exit 0
fi

TAP_REPOSITORY="${TAP_REPOSITORY:-GCWing/homebrew-tap}"
[[ "$TAP_REPOSITORY" =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9._-]+$ &&
   "${TAP_REPOSITORY#*/}" != . && "${TAP_REPOSITORY#*/}" != .. ]] || {
  echo "::error::HOMEBREW_TAP_REPOSITORY must be an owner/repository pair."
  exit 1
}
echo "Dispatching openbitfun-release-published for ${RELEASE_TAG} to ${TAP_REPOSITORY}"
PAYLOAD="$(jq -cn --arg tag_name "${RELEASE_TAG}" '{
  event_type: "openbitfun-release-published",
  client_payload: {
    tag_name: $tag_name,
    primary_binary: "openbitfun"
  }
}')"
curl -fsSL -X POST \
  -H "Authorization: Bearer ${GH_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "${GITHUB_API_URL}/repos/${TAP_REPOSITORY}/dispatches" \
  -d "$PAYLOAD"
