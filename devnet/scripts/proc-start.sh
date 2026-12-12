# Shared by the devnet scripts: how they tell one process from another that
# later gets its number (its start, read the same way wherever a launch is
# recorded or checked), and how they tell a removed file from one they cannot
# look up. Sourced (`. scripts/proc-start.sh`) by devnet-launch.sh,
# devnet-stop.sh, devnet-test.sh and devnet-clients.sh; devnet-owner.mjs runs
# start_of from here.
#
# A start is ps's start time in one fixed format (whole seconds) and, where
# Linux's /proc gives it, " +" and the start in clock ticks since boot (a
# hundredth of a second, typically), so two processes started in the same
# second differ. Elsewhere (macOS) only whole seconds are compared: a process
# that gets a recorded number and starts within the same second looks alike.
# Both print nothing when there is no such process, including when it exits
# between the two reads, so a caller never compares a half-read start.

# Fields 3 onward of /proc/$1/stat (state, ppid, pgrp, ...); the command name
# before them can hold spaces and parentheses, so it is cut at the last ") ".
_stat_fields() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null; }

# Start of process $1.
start_of() {
  if [ -e "/proc/$$/stat" ]; then
    _f="$(_stat_fields "$1")" || _f=""
    _t="$(printf '%s\n' "$_f" | cut -d' ' -f20)"
    case "$_t" in '' | *[!0-9]*) return 0 ;; esac
    _l="$(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null)" || _l=""
    [ -z "$_l" ] || printf '%s +%s\n' "$_l" "$_t"
  else
    LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null || true
  fi
}

# Is there no file $1? Yes only when looking it up fails with "No such file
# or directory" (ENOENT, read from the lookup's own error in the C locale);
# a lookup that fails for any other reason, such as a folder that cannot be
# searched, is not absence.
absent() {
  _e="$(LC_ALL=C ls -d -- "$1" 2>&1)" && return 1
  case "$_e" in *"No such file or directory"*) return 0 ;; esac
  return 1
}

# "GROUP START" of process $1, the group and the clock ticks (or, without
# /proc, the group and the start time) from one read, so they belong to the
# same process.
group_start() {
  if [ -e "/proc/$$/stat" ]; then
    _f="$(_stat_fields "$1")" || _f=""
    _g="$(printf '%s\n' "$_f" | cut -d' ' -f3)"
    _t="$(printf '%s\n' "$_f" | cut -d' ' -f20)"
    case "$_g" in '' | *[!0-9]*) return 0 ;; esac
    case "$_t" in '' | *[!0-9]*) return 0 ;; esac
    _l="$(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null)" || _l=""
    [ -z "$_l" ] || printf '%s %s +%s\n' "$_g" "$_l" "$_t"
  else
    LC_ALL=C TZ=UTC ps -o pgid=,lstart= -p "$1" 2>/dev/null | sed 's/^ *//' || true
  fi
}
