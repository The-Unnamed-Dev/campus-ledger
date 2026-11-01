#!/usr/bin/env bash

# sdkmanager may close stdin after accepting all licenses. Only yes's SIGPIPE
# (141) is expected; the installer's own nonzero status must always propagate.
sdkmanager_with_yes() {
  local -a statuses
  if yes | "$@"; then
    return 0
  else
    statuses=("${PIPESTATUS[@]}")
  fi
  if [ "${statuses[1]}" -ne 0 ]; then
    return "${statuses[1]}"
  fi
  if [ "${statuses[0]}" -ne 141 ]; then
    return "${statuses[0]}"
  fi
  return 0
}
