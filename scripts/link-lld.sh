#!/bin/sh
# scriptc passes all of its clang arguments, including the runtime pack and target.
exec clang -fuse-ld=lld "$@"
