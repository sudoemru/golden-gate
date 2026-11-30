#!/bin/sh
# Golden Gate installer for macOS and Linux (POSIX sh).
#
#   sh install.sh                                  # npm, tag "beta" (once published)
#   sh install.sh --source ./sudoemru-open-gate-0.9.0-beta.3.tgz
#   sh install.sh --source https://github.com/<owner>/<repo>/releases/download/v0.9.0-beta.3/sudoemru-open-gate-0.9.0-beta.3.tgz
#   sh install.sh --uninstall
#
# What it does: checks Node, verifies the tarball's sha256 when a checksum is
# available, runs `npm install -g --prefix <dir>` into a folder you own (never
# sudo), and prints the next steps. What it never does: edit an agent's config,
# your shell profile, ~/.opengate, or run `opengate init` for you.
#
# Everything runs inside main(), called on the last line: a download cut short
# must not execute half a script.

set -eu

PKG=@sudoemru/open-gate
MIN_NODE="22.13"

source_arg=${OPENGATE_INSTALL_SOURCE:-}
tag=${OPENGATE_INSTALL_TAG:-beta}
sha_arg=${OPENGATE_INSTALL_SHA256:-}
sums_arg=${OPENGATE_INSTALL_CHECKSUMS:-}
prefix=${OPENGATE_INSTALL_PREFIX:-}
uninstall=false
tmpdir=

usage() {
    cat >&2 <<'EOF'
Usage: install.sh [options]
  --source <spec>      npm spec (@sudoemru/open-gate@beta), local .tgz path, or https URL of a .tgz
  --tag <tag>          npm dist-tag when no --source is given (default: beta)
  --sha256 <hex>       expected sha256 of the tarball
  --checksums <f|url>  a SHA256SUMS file (path or https URL); matched by file name
  --prefix <dir>       npm prefix to install into (default: your writable npm prefix, else ~/.local)
  --uninstall          remove Golden Gate (keeps ~/.opengate and agent hook entries)
  --yes                accepted for compatibility; the installer never prompts
  -h, --help
Env: OPENGATE_INSTALL_SOURCE / _TAG / _SHA256 / _CHECKSUMS / _PREFIX
EOF
}

fail() {
    echo "Golden Gate installation stopped: $*" >&2
    exit 1
}

cleanup() {
    if [ -n "$tmpdir" ] && [ -d "$tmpdir" ]; then
        rm -f "$tmpdir"/* 2>/dev/null || true
        rmdir "$tmpdir" 2>/dev/null || true
    fi
}

node_is_supported() {
    command -v node >/dev/null 2>&1 || return 1
    node -e '
        const [major, minor] = process.versions.node.split(".").map(Number);
        process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1);
    ' >/dev/null 2>&1
}

# fetch <https-url> <dest>. Plain http is accepted for loopback only (a local server in a test).
# Tool order: curl, wget, then Node's own fetch (Node is already required; slim container images have neither
# curl nor wget). OPENGATE_INSTALL_FETCHER=curl|wget|node forces one.
fetch() {
    case $1 in
        https://*|http://127.0.0.1[:/]*|http://localhost[:/]*) ;;
        *) fail "only https:// URLs are accepted (got $1)." ;;
    esac
    fetcher=${OPENGATE_INSTALL_FETCHER:-auto}
    if [ "$fetcher" = auto ]; then
        if command -v curl >/dev/null 2>&1; then fetcher=curl
        elif command -v wget >/dev/null 2>&1; then fetcher=wget
        else fetcher=node
        fi
    fi
    case $fetcher in
        curl) curl -fsSL -o "$2" "$1" ;;
        wget) wget -q -O "$2" "$1" ;;
        node)
            node -e '
                fetch(process.argv[1])
                    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
                    .then((b) => require("node:fs").writeFileSync(process.argv[2], Buffer.from(b)))
                    .catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
            ' "$1" "$2"
            ;;
        *) fail "OPENGATE_INSTALL_FETCHER must be curl, wget or node (got $fetcher)." ;;
    esac
}

sha256_of() {
    node -e '
        const h = require("node:crypto").createHash("sha256");
        h.update(require("node:fs").readFileSync(process.argv[1]));
        console.log(h.digest("hex"));
    ' "$1"
}

# lookup_sum <sums-file> <name>: the hex for <name> in "<hex>  <name>" lines.
lookup_sum() {
    awk -v n="$2" '$2 == n || $2 == "*" n { print tolower($1); exit }' "$1"
}

# A writable global folder: <prefix>/lib/node_modules, or <prefix> itself.
prefix_is_writable() {
    [ -d "$1" ] || return 1
    if [ -d "$1/lib/node_modules" ]; then
        [ -w "$1/lib/node_modules" ] && [ -w "$1/bin" ]
    else
        [ -w "$1" ]
    fi
}

resolve_prefix() {
    [ -z "$prefix" ] || return 0
    current=$(npm prefix -g 2>/dev/null || true)
    if [ -n "$current" ] && prefix_is_writable "$current"; then
        prefix=$current
    else
        prefix=$HOME/.local
    fi
}

installed_version() {
    if [ -x "$prefix/bin/opengate" ]; then
        "$prefix/bin/opengate" --version 2>/dev/null || true
    fi
}

path_hint() {
    case ":$PATH:" in
        *":$prefix/bin:"*) ;;
        *)
            echo ""
            echo "$prefix/bin is not on your PATH. Add it (the installer does not edit your profile):"
            echo "  export PATH=\"$prefix/bin:\$PATH\""
            ;;
    esac
}

# Sets $pkg_spec to what npm should install; downloads and verifies a tarball.
prepare_source() {
    src=$source_arg
    [ -n "$src" ] || src="$PKG@$tag"
    expected=$sha_arg
    sums=
    name=

    case $src in
        https://*|http://127.0.0.1[:/]*|http://localhost[:/]*)
            tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/opengate-install.XXXXXX")
            name=${src##*/}
            name=${name%%\?*}
            echo "Downloading $src"
            fetch "$src" "$tmpdir/$name" || fail "download failed: $src"
            if [ -z "$expected" ] && [ -z "$sums_arg" ]; then
                if fetch "${src%/*}/SHA256SUMS" "$tmpdir/SHA256SUMS" 2>/dev/null; then
                    sums=$tmpdir/SHA256SUMS
                fi
            fi
            file=$tmpdir/$name
            ;;
        http://*)
            fail "only https:// URLs are accepted (got $src)."
            ;;
        *)
            if [ -f "$src" ]; then
                file=$src
                name=${src##*/}
                if [ -z "$expected" ] && [ -z "$sums_arg" ]; then
                    if [ "${src%/*}" != "$src" ] && [ -f "${src%/*}/SHA256SUMS" ]; then
                        sums=${src%/*}/SHA256SUMS
                    elif [ "${src%/*}" = "$src" ] && [ -f ./SHA256SUMS ]; then
                        sums=./SHA256SUMS
                    fi
                fi
            else
                # An npm spec (@sudoemru/open-gate@beta, a registry name). npm checks the
                # registry's integrity hash itself; a tarball checksum does not apply.
                case $src in
                    *.tgz|*.tar.gz|./*|/*) fail "file not found: $src" ;;
                esac
                if [ -n "$expected" ] || [ -n "$sums_arg" ]; then
                    fail "--sha256/--checksums apply to a tarball (--source <file.tgz|https-url>), not to the npm spec $src."
                fi
                pkg_spec=$src
                echo "Source: npm registry ($src; npm verifies the registry integrity hash)."
                return 0
            fi
            ;;
    esac

    # --checksums: a path or an https URL.
    if [ -n "$sums_arg" ]; then
        case $sums_arg in
            https://*|http://127.0.0.1[:/]*|http://localhost[:/]*)
                [ -n "$tmpdir" ] || tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/opengate-install.XXXXXX")
                fetch "$sums_arg" "$tmpdir/SHA256SUMS.arg" || fail "could not download the checksum file: $sums_arg"
                sums=$tmpdir/SHA256SUMS.arg
                ;;
            *)
                [ -f "$sums_arg" ] || fail "checksum file not found: $sums_arg"
                sums=$sums_arg
                ;;
        esac
        expected=$(lookup_sum "$sums" "$name")
        [ -n "$expected" ] || fail "$name has no line in $sums_arg."
    elif [ -z "$expected" ] && [ -n "$sums" ]; then
        expected=$(lookup_sum "$sums" "$name")
        [ -n "$expected" ] || echo "Warning: $sums has no entry for $name; integrity not verified." >&2
    fi

    if [ -n "$expected" ]; then
        actual=$(sha256_of "$file")
        expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
        if [ "$actual" != "$expected" ]; then
            fail "sha256 mismatch for $name: expected $expected, got $actual. Nothing was installed."
        fi
        echo "sha256 verified: $actual"
    else
        echo "Warning: no checksum available for $name; integrity not verified (pass --sha256 or --checksums)." >&2
    fi

    case $file in
        /*) pkg_spec=$file ;;
        *) pkg_spec=$PWD/$file ;;
    esac
}

main() {
    while [ "$#" -gt 0 ]; do
        case $1 in
            --source|--tag|--sha256|--checksums|--prefix)
                [ "$#" -ge 2 ] || { usage; fail "$1 needs a value."; }
                case $1 in
                    --source) source_arg=$2 ;;
                    --tag) tag=$2 ;;
                    --sha256) sha_arg=$2 ;;
                    --checksums) sums_arg=$2 ;;
                    --prefix) prefix=$2 ;;
                esac
                shift 2
                ;;
            --uninstall) uninstall=true; shift ;;
            --yes|-y) shift ;;
            -h|--help) usage; exit 0 ;;
            *) usage; fail "Unknown option: $1" ;;
        esac
    done

    trap cleanup EXIT

    if ! node_is_supported; then
        echo "Node.js $MIN_NODE or newer is required." >&2
        echo "Get it from https://nodejs.org/en/download, or with a version manager (nvm, fnm, mise, brew install node)," >&2
        echo "then run this installer again." >&2
        fail "Node.js $MIN_NODE or newer was not found."
    fi
    command -v npm >/dev/null 2>&1 || fail "npm is not available even though Node.js is installed. Repair Node.js, then run this installer again."

    resolve_prefix
    old=$(installed_version)

    if [ "$uninstall" = true ]; then
        if [ -z "$old" ] && [ ! -d "$prefix/lib/node_modules/$PKG" ]; then
            echo "Golden Gate is not installed under $prefix. Nothing to do."
            exit 0
        fi
        npm uninstall -g --prefix "$prefix" "$PKG" || fail "npm could not uninstall Golden Gate from $prefix."
        echo "Golden Gate removed from $prefix."
        echo "Left in place: ~/.opengate (your ledger and policy) and any hook entries already written into agent configs."
        exit 0
    fi

    pkg_spec=
    prepare_source

    echo "Installing Golden Gate into $prefix"
    # Up to 0.9.0-beta.30 the package was called open-gate; both names own the `opengate` bin link.
    if [ -d "$prefix/lib/node_modules/open-gate" ]; then
        npm uninstall -g --prefix "$prefix" open-gate >/dev/null 2>&1 || true
    fi
    mkdir -p "$prefix" || fail "cannot create $prefix."
    npm install -g --prefix "$prefix" --no-fund --no-audit "$pkg_spec" \
        || fail "npm could not install Golden Gate from $pkg_spec into $prefix (a folder you cannot write to? pass --prefix <dir you own>)."

    new=$(installed_version)
    [ -n "$new" ] || fail "opengate was not found at $prefix/bin/opengate after installation."
    if [ -z "$old" ]; then
        echo "Installed Golden Gate $new."
    elif [ "$old" = "$new" ]; then
        echo "Golden Gate $new was already installed; reinstalled in place."
    else
        echo "Upgraded Golden Gate $old -> $new."
    fi

    path_hint
    echo ""
    echo "Next steps (the installer changed nothing outside $prefix):"
    echo "  opengate init      # connect your agents; shows what it will change"
    echo "  opengate doctor    # proves the hooks actually run"
}

main "$@"
