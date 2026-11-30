#!/bin/sh
# Tiny client for todo.starstucklab.com.
#   tools/todo.sh GET  /summary
#   tools/todo.sh POST /items '{"project":"forsyth","title":"…","priority":1}'
#   tools/todo.sh POST /items/12/comments '{"body":"…","author":"claude:forsyth"}'
# Reads TODO_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET from
# ~/.config/starstucklab/todo.env (chmod 600). Never commit that file.
set -eu
ENV_FILE="${TODO_ENV:-$HOME/.config/starstucklab/todo.env}"
[ -f "$ENV_FILE" ] && . "$ENV_FILE"
URL="${TODO_URL:-https://todo.starstucklab.com}"
METHOD="$1"; PATH_="$2"; BODY="${3:-}"
set -- -sS -X "$METHOD" "$URL/api$PATH_"
if [ -n "${CF_ACCESS_CLIENT_ID:-}" ]; then
  set -- "$@" -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
fi
if [ -n "${TODO_DEV_USER:-}" ]; then set -- "$@" -H "x-dev-user: $TODO_DEV_USER"; fi
if [ -n "$BODY" ]; then
  if [ "$BODY" = "-" ]; then set -- "$@" -H 'content-type: application/json' --data-binary @-
  else set -- "$@" -H 'content-type: application/json' --data-binary "$BODY"; fi
fi
exec curl "$@"
