# cline: the Termux command daemon.
#
# One per workspace command channel, launched as a single Termux RUN_COMMAND
# task that never completes — which is also what keeps this shell in Termux's
# foreground cgroup while the screen is off (a finished task's tree is fair
# game for Doze). Every command the host runtime issues arrives as one line on
# this socket and leaves as one line; diagnostics go to the daemon log, never
# to the socket, because one stray byte here corrupts the next answer.
#
# Wire (TermuxChannelClient.kt is the only other speaker):
#   request   "<id> <timeoutMs> <base64 of the script>\n"
#   answer    "<id> <exitCode> <truncated 0|1> <base64 stdout> <base64 stderr>\n"
#
# Written for bash: /dev/tcp is a bash feature, and the app starts this file
# with `bash -lc`. __PORT__, __TOKEN__ and __MAX_OUTPUT__ are replaced by
# TermuxChannelClient before the task is started.
exec 3<>/dev/tcp/127.0.0.1/__PORT__ || exit 70
printf '%s\n' '__TOKEN__' >&3
umask 077
BASE="${HOME:-/data/data/com.termux/files/home}/.cache/cline-termux-channel"
mkdir -p "$BASE" || exit 71
# A daemon killed outright leaves its work dir behind; the next one sweeps.
rm -rf "$BASE"/run-* 2>/dev/null
WORK="$BASE/run-$$"
mkdir -p "$WORK" || exit 71
exec 2>"$WORK/daemon.log"
# stdin and stdout become the socket; fd 3 is spent once both point at it.
exec 0<&3 1>&3 3>&-
trap 'rm -rf "$WORK"' EXIT HUP INT TERM
while read -r id tms b64; do
  case "$id" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
  case "$tms" in ''|*[!0-9]*) continue ;; esac
  case "$b64" in ''|*[!A-Za-z0-9+/=]*) continue ;; esac
  script="$WORK/cmd-$id"
  out="$WORK/out-$id"
  err="$WORK/err-$id"
  : > "$out"
  : > "$err"
  if printf %s "$b64" | base64 -d > "$script" 2>>"$WORK/daemon.log"; then
    body=$(cat "$script")
    if command -v timeout >/dev/null 2>&1; then
      sec=$(( (tms + 999) / 1000 ))
      [ "$sec" -ge 1 ] || sec=1
      timeout "$sec" bash -lc "$body" </dev/null >"$out" 2>"$err"
      code=$?
    else
      # No coreutils timeout: run unbounded rather than drop the ceiling.
      bash -lc "$body" </dev/null >"$out" 2>"$err"
      code=$?
    fi
    trunc=0
    for f in "$out" "$err"; do
      sz=$(wc -c < "$f" 2>/dev/null)
      sz=${sz//[^0-9]/}
      if [ "${sz:-0}" -gt __MAX_OUTPUT__ ]; then
        head -c __MAX_OUTPUT__ "$f" > "$f.cap" && mv "$f.cap" "$f"
        trunc=1
      fi
    done
  else
    : > "$out"
    printf '%s\n' 'cline: the command payload could not be decoded' > "$err"
    code=71
    trunc=1
  fi
  ob=$(base64 < "$out" | tr -d '\n') || exit 72
  eb=$(base64 < "$err" | tr -d '\n') || exit 72
  printf '%s %s %s %s %s\n' "$id" "$code" "$trunc" "$ob" "$eb" || exit 72
  rm -f "$script" "$out" "$err"
done