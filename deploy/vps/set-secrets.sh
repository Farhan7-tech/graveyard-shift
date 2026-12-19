#!/usr/bin/env bash
# Run interactively by the OWNER, logged in as the user `graveyard`:   bash deploy/vps/set-secrets.sh
# Reads ANTHROPIC_API_KEY and GITHUB_TOKEN without echoing them (read -rs, never in argv), writes
# ~/.config/graveyard-shift/secrets.env with mode 600 and gives the Anthropic key to `tirion auth set anthropic` on stdin.
# It prints only which variables are set, never a value.
set -euo pipefail
umask 077

if [[ ! -t 0 ]]; then
  echo "set-secrets: run this in an interactive terminal; the values are read from the keyboard." >&2
  exit 2
fi

dir="${HOME}/.config/graveyard-shift"
file="${dir}/secrets.env"
mkdir -p "$dir"
chmod 700 "$dir"

read -rsp "ANTHROPIC_API_KEY: " anthropic_key
echo
read -rsp "GITHUB_TOKEN: " github_token
echo

if [[ -z "$anthropic_key" || -z "$github_token" ]]; then
  echo "set-secrets: both values are required; nothing was written." >&2
  exit 2
fi
case "$anthropic_key$github_token" in
  *$'\n'* | *$'\r'* | *\"* | *\'* | *' '*)
    echo "set-secrets: a value contains a space, quote or line break; nothing was written." >&2
    exit 2
    ;;
  *)
    ;;
esac

tmp="$(mktemp "${dir}/.secrets.env.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
printf 'ANTHROPIC_API_KEY=%s\nGITHUB_TOKEN=%s\n' "$anthropic_key" "$github_token" >"$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$file"
trap - EXIT

# The key goes to Tirion on standard input only.
printf '%s' "$anthropic_key" | tirion auth set anthropic

unset anthropic_key github_token
echo "set-secrets: ANTHROPIC_API_KEY is set (secrets.env and tirion auth)"
echo "set-secrets: GITHUB_TOKEN is set (secrets.env)"
echo "set-secrets: file ${file} has mode $(stat -c %a "$file")"
