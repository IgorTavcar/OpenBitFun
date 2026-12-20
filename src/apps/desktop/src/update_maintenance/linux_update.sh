# Called by the local updater after staging the verified package.
set -u
pid="$1"
stage="$2"
target="$3"
receipt="$4"
version="$5"
shift 5

attempt=0
while kill -0 "$pid" 2>/dev/null; do
    [ "$attempt" -lt 60 ] || exit 1
    attempt=$((attempt + 1))
    sleep 1
done

"$@" &
app="$!"
sleep 2
if kill -0 "$app" 2>/dev/null || wait "$app"; then
    rm -rf -- "$stage"
    exit 0
fi

# The primary publication was atomic. If the new process fails immediately,
# preserve both bundles unless the original can be restored and restarted.
if mv -T -- "$target" "$stage/failed"; then
    if mv -T -- "$stage/OpenBitFun" "$target"; then
        temporary="$receipt.$$.tmp"
        printf '{"version":"%s","success":false,"error":"The update failed to start. The previous version was restored."}\n' "$version" > "$temporary" &&
            mv -f -- "$temporary" "$receipt"
        rm -rf -- "$stage"
        exec "$@"
    fi
    mv -T -- "$stage/failed" "$target"
fi
exit 1
