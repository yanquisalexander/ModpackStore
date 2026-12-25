#!/usr/bin/env bash
# install-worker.sh — Instalador auto-detectable solo-worker para Linux.
#
# Características:
#   - Auto-detecta distro, arquitectura, libc (glibc/musl), RAM/cgroups, CPU, swap y disco.
#   - Soporta 3 modos:
#       binary  : binario precompilado `deno compile` (mínimo RAM, cero Deno en el host)
#       tarball : paquete ligero solo-worker (`backend/` + `shared/errors.ts`) + Deno
#       docker  : contenedor multi-arch `ghcr.io/yanquisalexander/modpack-worker`
#   - En `--mode auto` (default): usa `binary` en glibc y cae a `tarball` en musl/Alpine.
#   - Realiza Enrollment central (intercambia token `mpe_` de 1 uso por `mpw_`).
#   - NO guarda credenciales de DB, R2, Redis ni CurseForge en disco.
#
# Uso:
#   curl -fsSL <url>/install-worker.sh | sudo bash -s -- \
#     --control-url https://api.tu-dominio.com \
#     --enroll-token mpe_xxxxxxxx_yyyy...
#
# Flags:
#   --control-url URL       URL base del backend API (obligatorio para enroll)
#   --enroll-token TOKEN    Token de enrollment de un uso (o prompt interactivo)
#   --mode MODE             auto | binary | tarball | docker (default: auto)
#   --docker                Alias de --mode docker
#   --version TAG           Tag del release (default: worker-latest)
#   --repo OWNER/REPO       Repositorio GitHub (default: yanquisalexander/ModpackStore)
#   --name NAME             Nombre del worker (default: hostname)
#   --tmp-dir PATH          Directorio temporal (default: /var/lib/modpack-worker/tmp)
#   --swap-size SIZE        Tamaño de swapfile (default: auto 1G si RAM<=1.5GB y swap=0)
#   --no-swap               Desactiva creación automática de swap
#   --update                Actualiza binario/tarball/imagen conservando config
#   --uninstall             Desinstala servicio y archivos (conserva /etc/modpack-worker salvo --purge)
#   --purge                 Junto con --uninstall borra también /etc y /var/lib
#   --non-interactive       No hace preguntas por stdin

set -euo pipefail

REPO="yanquisalexander/ModpackStore"
WORKER_RELEASE_TAG="worker-latest"
MODE="auto"
CONTROL_URL=""
ENROLL_TOKEN=""
WORKER_NAME="$(hostname 2>/dev/null || echo modpack-worker)"
TMP_DIR="/var/lib/modpack-worker/tmp"
SWAP_SIZE=""
NO_SWAP=0
ACTION="install"
PURGE=0
NON_INTERACTIVE=0

WORKER_USER="modpack-worker"
INSTALL_DIR="/opt/modpack-worker"
CONFIG_DIR="/etc/modpack-worker"
CONFIG_FILE="${CONFIG_DIR}/worker.json"
STATE_DIR="/var/lib/modpack-worker"
SYSTEMD_UNIT="/etc/systemd/system/modpack-worker.service"
OPENRC_UNIT="/etc/init.d/modpack-worker"
DOCKER_CONTAINER="modpack-worker"

info()  { printf "\033[1;34m[INFO]\033[0m %s\n" "$*"; }
ok()    { printf "\033[1;32m[ OK ]\033[0m %s\n" "$*"; }
warn()  { printf "\033[1;33m[WARN]\033[0m %s\n" "$*"; }
fail()  { printf "\033[1;31m[ERR ]\033[0m %s\n" "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --control-url) CONTROL_URL="${2%/}"; shift 2 ;;
        --enroll-token) ENROLL_TOKEN="$2"; shift 2 ;;
        --mode) MODE="$2"; shift 2 ;;
        --docker) MODE="docker"; shift ;;
        --version) WORKER_RELEASE_TAG="$2"; shift 2 ;;
        --repo) REPO="$2"; shift 2 ;;
        --name) WORKER_NAME="$2"; shift 2 ;;
        --tmp-dir) TMP_DIR="$2"; shift 2 ;;
        --swap-size) SWAP_SIZE="$2"; shift 2 ;;
        --no-swap) NO_SWAP=1; shift ;;
        --update) ACTION="update"; shift ;;
        --uninstall) ACTION="uninstall"; shift ;;
        --purge) PURGE=1; shift ;;
        --non-interactive) NON_INTERACTIVE=1; shift ;;
        -h|--help)
            sed -n '2,35p' "$0"
            exit 0
            ;;
        *) fail "Flag desconocido: $1" ;;
    esac
done

[[ "$(uname -s)" == "Linux" ]] || fail "Este instalador solo soporta Linux."
[[ "${EUID:-$(id -u)}" -eq 0 ]] || fail "Ejecuta este script como root (sudo)."

if [[ -n "$ENROLL_TOKEN" && ! "$ENROLL_TOKEN" =~ ^mpe_[0-9a-f]{8}_.{16,}$ ]]; then
    fail "El --enroll-token '${ENROLL_TOKEN:0:16}...' no tiene formato válido (mpe_<8hex>_<secret>). Reemplázalo por un token real generado en Panel de Administración → Workers & Colas."
fi

if [[ "$ACTION" == "uninstall" ]]; then
    info "Desinstalando modpack-worker..."
    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q "modpack-worker.service"; then
        systemctl stop modpack-worker 2>/dev/null || true
        systemctl disable modpack-worker 2>/dev/null || true
        rm -f "$SYSTEMD_UNIT"
        systemctl daemon-reload 2>/dev/null || true
    fi
    if [[ -f "$OPENRC_UNIT" ]]; then
        rc-service modpack-worker stop 2>/dev/null || true
        rc-update del modpack-worker default 2>/dev/null || true
        rm -f "$OPENRC_UNIT"
    fi
    if command -v docker >/dev/null 2>&1; then
        docker rm -f "$DOCKER_CONTAINER" 2>/dev/null || true
    fi
    rm -rf "$INSTALL_DIR"
    if [[ "$PURGE" -eq 1 ]]; then
        rm -rf "$CONFIG_DIR" "$STATE_DIR"
        userdel "$WORKER_USER" 2>/dev/null || true
        ok "Desinstalación completa (con --purge)."
    else
        ok "Servicio y binarios eliminados. Config conservada en $CONFIG_DIR (usa --purge para borrarla)."
    fi
    exit 0
fi

# ── 1. Detección de sistema, arquitectura, libc, RAM, CPU, disco ──
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
    x86_64|amd64) ARCH="x86_64"; DOCKER_ARCH="amd64" ;;
    aarch64|arm64) ARCH="aarch64"; DOCKER_ARCH="arm64" ;;
    *) fail "Arquitectura no soportada: $ARCH_RAW" ;;
esac

DISTRO="linux"
DISTRO_ID="unknown"
if [[ -f /etc/os-release ]]; then
    # Leer en subshell para no sobrescribir variables globales (ej. VERSION, HOME, etc.)
    DISTRO="$( (source /etc/os-release; printf '%s' "${PRETTY_NAME:-${ID:-linux}}") )"
    DISTRO_ID="$( (source /etc/os-release; printf '%s' "${ID:-unknown}") )"
fi

LIBC="glibc"
if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
        LIBC="musl"
    fi
elif [[ -f /etc/alpine-release ]]; then
    LIBC="musl"
fi

INIT_SYS="none"
if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    INIT_SYS="systemd"
elif command -v rc-service >/dev/null 2>&1; then
    INIT_SYS="openrc"
fi

detect_mem_mb() {
    local bytes=""
    if [[ -f /sys/fs/cgroup/memory.max ]]; then
        local v2
        v2="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)"
        if [[ "$v2" != "max" && "$v2" =~ ^[0-9]+$ ]]; then
            bytes="$v2"
        fi
    elif [[ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]]; then
        local v1
        v1="$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || true)"
        if [[ "$v1" =~ ^[0-9]+$ ]] && [[ "$v1" -lt 9223372036854771707 ]]; then
            bytes="$v1"
        fi
    fi

    if [[ -n "$bytes" ]]; then
        echo $((bytes / 1024 / 1024))
    else
        awk '/MemTotal:/ {print int($2/1024)}' /proc/meminfo
    fi
}

RAM_MB="$(detect_mem_mb)"
SWAP_MB="$(awk '/SwapTotal:/ {print int($2/1024)}' /proc/meminfo)"
CPU_CORES="$(nproc 2>/dev/null || echo 1)"

if [[ "$RAM_MB" -lt 700 ]]; then
    AUTO_PROFILE="survival"
    V8_MAX_RAM=$(( RAM_MB > 320 ? RAM_MB - 192 : 128 ))
    MEM_HIGH_MB=$(( RAM_MB > 128 ? RAM_MB - 64 : RAM_MB ))
    MEM_MAX_MB="$RAM_MB"
elif [[ "$RAM_MB" -lt 1300 ]]; then
    AUTO_PROFILE="small"
    V8_MAX_RAM=$(( RAM_MB - 256 ))
    MEM_HIGH_MB=$(( RAM_MB - 96 ))
    MEM_MAX_MB="$RAM_MB"
else
    AUTO_PROFILE="standard"
    V8_MAX_RAM=$(( RAM_MB - 384 ))
    MEM_HIGH_MB=$(( RAM_MB - 256 ))
    MEM_MAX_MB="$RAM_MB"
fi

mkdir -p "$(dirname "$TMP_DIR")"
DISK_FREE_MB="$(df -Pm "$(dirname "$TMP_DIR")" | awk 'NR==2 {print $4}')"

info "Host detectado: $DISTRO ($ARCH, libc=$LIBC, init=$INIT_SYS)"
info "Recursos: RAM=${RAM_MB}MB swap=${SWAP_MB}MB CPU=${CPU_CORES} disco_libre=${DISK_FREE_MB}MB"
info "Perfil recomendado: ${AUTO_PROFILE} (V8 heap=${V8_MAX_RAM}MB)"

if [[ "$DISK_FREE_MB" -lt 1024 ]]; then
    warn "Espacio libre bajo (<1GB) en $(dirname "$TMP_DIR"). Considera pasar --tmp-dir a un disco más grande."
fi

# ── 2. Dependencias mínimas del sistema ──
install_base_deps() {
    local missing=()
    for cmd in curl tar sha256sum unzip df jq; do
        command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
    done
    if [[ "${#missing[@]}" -eq 0 ]]; then
        ok "Dependencias base ya instaladas."
        return
    fi
    info "Instalando dependencias faltantes: ${missing[*]}..."
    if command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq
        DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates tar unzip coreutils jq >/dev/null
    elif command -v apk >/dev/null 2>&1; then
        apk add --no-cache curl ca-certificates tar unzip coreutils jq bash >/dev/null
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y -q curl ca-certificates tar unzip coreutils jq >/dev/null
    elif command -v yum >/dev/null 2>&1; then
        yum install -y -q curl ca-certificates tar unzip coreutils jq >/dev/null
    elif command -v pacman >/dev/null 2>&1; then
        pacman -Sy --noconfirm --needed curl ca-certificates tar unzip coreutils jq >/dev/null
    else
        fail "Faltan dependencias requeridas: ${missing[*]}"
    fi
}

install_base_deps

# ── 3. Auto-swap seguro para hosts low-RAM (<=1.5GB, 0 swap, >=4GB disco libre) ──
setup_swap_if_needed() {
    if [[ "$NO_SWAP" -eq 1 ]] || [[ "$SWAP_MB" -gt 0 ]]; then
        return
    fi

    local target_size="$SWAP_SIZE"
    if [[ -z "$target_size" ]]; then
        if [[ "$RAM_MB" -le 1536 ]] && [[ "$DISK_FREE_MB" -ge 4096 ]]; then
            target_size="1G"
        elif [[ "$RAM_MB" -le 1024 ]]; then
            warn "RAM baja (${RAM_MB}MB), 0MB swap y disco limitado (${DISK_FREE_MB}MB). Usa --swap-size 1G si quieres crear swap."
            return
        else
            return
        fi
    fi

    if [[ -f /swapfile ]]; then
        info "Activando /swapfile existente..."
        chmod 600 /swapfile
        swapon /swapfile 2>/dev/null || { warn "No se pudo activar /swapfile (¿contenedor sin permisos?); continuando sin swap."; return; }
        ok "Swap existente activado."
        return
    fi

    info "Auto-ajustando swap (${target_size}) para evitar OOM en ${RAM_MB}MB RAM..."
    local count_mb=1024
    if [[ "$target_size" =~ ^([0-9]+)[Gg]$ ]]; then
        count_mb=$(( BASH_REMATCH[1] * 1024 ))
    elif [[ "$target_size" =~ ^([0-9]+)[Mm]$ ]]; then
        count_mb="${BASH_REMATCH[1]}"
    fi

    if ! (fallocate -l "$target_size" /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count="$count_mb" status=none); then
        warn "No se pudo crear /swapfile; continuando sin swap."
        rm -f /swapfile
        return
    fi
    chmod 600 /swapfile
    if ! mkswap /swapfile >/dev/null 2>&1 || ! swapon /swapfile 2>/dev/null; then
        warn "No se pudo activar swap (normal en contenedores LXC/OpenVZ sin permiso); limpiando /swapfile y continuando."
        rm -f /swapfile
        return
    fi
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    if command -v sysctl >/dev/null 2>&1; then
        sysctl -w vm.swappiness=10 >/dev/null 2>&1 || true
        grep -q '^vm.swappiness=' /etc/sysctl.conf 2>/dev/null || echo 'vm.swappiness=10' >> /etc/sysctl.conf
    fi
    SWAP_MB="$count_mb"
    ok "Swap de ${target_size} creado y activado (vm.swappiness=10)."
}

setup_swap_if_needed

# ── 4. Resolución del modo ──
if [[ "$MODE" == "auto" ]]; then
    if [[ "$LIBC" == "glibc" ]]; then
        MODE="binary"
    else
        warn "libc musl detectada (${DISTRO_ID}); usando modo 'tarball' (o usa --docker)."
        MODE="tarball"
    fi
fi
info "Modo de instalación seleccionado: $MODE"

RELEASE_BASE="https://github.com/${REPO}/releases/download/${WORKER_RELEASE_TAG}"
IMAGE_OWNER="$(echo "${REPO%%/*}" | tr '[:upper:]' '[:lower:]')"
DOCKER_IMAGE="ghcr.io/${IMAGE_OWNER}/modpack-worker:${WORKER_RELEASE_TAG}"
info "Release URL: ${RELEASE_BASE}"

# ── 5. Usuario y directorios ──
mkdir -p "$CONFIG_DIR" "$STATE_DIR" "$TMP_DIR"
chmod 700 "$CONFIG_DIR"

if [[ "$MODE" != "docker" ]]; then
    if ! id "$WORKER_USER" >/dev/null 2>&1; then
        useradd --system --home-dir "$STATE_DIR" --shell /usr/sbin/nologin "$WORKER_USER" 2>/dev/null \
            || adduser -S -D -H -h "$STATE_DIR" "$WORKER_USER" 2>/dev/null \
            || fail "No se pudo crear el usuario $WORKER_USER"
    fi
    mkdir -p "$INSTALL_DIR"
fi

# ── 6. Descarga y verificación SHA-256 ──
download_and_verify() {
    local asset="$1"
    local dest="$2"
    local sums_file="$3"
    curl -fsSL "${RELEASE_BASE}/${asset}" -o "$dest" || return 1
    if [[ -s "$sums_file" ]]; then
        local expected
        expected="$(grep " ${asset}\$" "$sums_file" | awk '{print $1}' || true)"
        if [[ -n "$expected" ]]; then
            local actual
            actual="$(sha256sum "$dest" | awk '{print $1}')"
            if [[ "$expected" != "$actual" ]]; then
                fail "SHA-256 mismatch para ${asset}"
            fi
            ok "SHA-256 verificado para ${asset}."
        fi
    fi
}

WORKDIR_TMP="$(mktemp -d)"
trap 'rm -rf "$WORKDIR_TMP"' EXIT

if [[ "$MODE" == "binary" || "$MODE" == "tarball" ]]; then
    SUMS_FILE="${WORKDIR_TMP}/SHA256SUMS.txt"
    curl -fsSL "${RELEASE_BASE}/SHA256SUMS.txt" -o "$SUMS_FILE" 2>/dev/null || : > "$SUMS_FILE"
fi

install_binary() {
    local asset="modpack-worker-linux-${ARCH}"
    info "Descargando binario precompilado (${asset})..."
    download_and_verify "$asset" "${WORKDIR_TMP}/${asset}" "$SUMS_FILE" || return 1
    mv "${WORKDIR_TMP}/${asset}" "${INSTALL_DIR}/modpack-worker" || return 1
    chmod 755 "${INSTALL_DIR}/modpack-worker" || return 1
    if ! "${INSTALL_DIR}/modpack-worker" --check >/dev/null 2>&1; then
        warn "El binario no pasó --check en este sistema."
        return 1
    fi
    ok "Binario instalado y verificado en ${INSTALL_DIR}/modpack-worker"
    return 0
}

install_deno_if_needed() {
    if command -v deno >/dev/null 2>&1 && deno --version >/dev/null 2>&1; then
        ok "Deno ya instalado: $(deno --version | head -n 1)"
        return
    fi
    info "Instalando Deno..."
    curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y >/dev/null
    chmod 755 /usr/local/bin/deno 2>/dev/null || true
    ok "Deno instalado: $(/usr/local/bin/deno --version | head -n 1)"
}

install_tarball() {
    install_deno_if_needed
    info "Descargando tarball solo-worker..."
    download_and_verify "modpack-worker.tar.gz" "${WORKDIR_TMP}/modpack-worker.tar.gz" "$SUMS_FILE"
    rm -rf "${INSTALL_DIR}/backend" "${INSTALL_DIR}/shared"
    tar -xzf "${WORKDIR_TMP}/modpack-worker.tar.gz" -C "$INSTALL_DIR"
    export DENO_DIR="${INSTALL_DIR}/.deno_cache"
    mkdir -p "$DENO_DIR"
    info "Pre-cacheando dependencias Deno (esto evita picos de RAM al arrancar)..."
    (cd "${INSTALL_DIR}/backend" && deno cache src/worker/worker-entry.ts src/worker/worker.tsx)
    ok "Tarball instalado y cacheado en ${INSTALL_DIR}/backend"
}

case "$MODE" in
    binary)
        if ! install_binary; then
            warn "Haciendo fallback automático a modo tarball..."
            MODE="tarball"
            install_tarball
        fi
        ;;
    tarball)
        install_tarball
        ;;
    docker)
        if ! command -v docker >/dev/null 2>&1; then
            info "Docker no encontrado. Instalando Docker..."
            curl -fsSL https://get.docker.com | sh >/dev/null
        fi
        info "Descargando imagen ${DOCKER_IMAGE}..."
        docker pull "$DOCKER_IMAGE"
        ok "Imagen Docker lista."
        ;;
    *)
        fail "Modo inválido: $MODE (usa auto|binary|tarball|docker)"
        ;;
esac

# ── 7. Enrollment central ──
if [[ "$ACTION" != "update" ]] || [[ ! -f "$CONFIG_FILE" ]]; then
    if [[ -z "$CONTROL_URL" ]]; then
        [[ "$NON_INTERACTIVE" -eq 0 ]] || fail "--control-url es obligatorio en modo --non-interactive"
        if [[ -r /dev/tty ]]; then
            read -r -p "URL del Control Plane (ej. https://api.tu-dominio.com): " CONTROL_URL < /dev/tty
        else
            read -r -p "URL del Control Plane (ej. https://api.tu-dominio.com): " CONTROL_URL
        fi
        CONTROL_URL="${CONTROL_URL%/}"
    fi
    if [[ -z "$ENROLL_TOKEN" ]]; then
        [[ "$NON_INTERACTIVE" -eq 0 ]] || fail "--enroll-token es obligatorio en modo --non-interactive"
        if [[ -r /dev/tty ]]; then
            read -r -s -p "Enrollment token (mpe_...): " ENROLL_TOKEN < /dev/tty
        else
            read -r -s -p "Enrollment token (mpe_...): " ENROLL_TOKEN
        fi
        echo
    fi
    [[ -n "$CONTROL_URL" && -n "$ENROLL_TOKEN" ]] || fail "control-url y enroll-token son obligatorios."
    [[ "$ENROLL_TOKEN" =~ ^mpe_[0-9a-f]{8}_.{16,}$ ]] || fail "El token '${ENROLL_TOKEN:0:16}...' no tiene formato válido (mpe_<8hex>_<secret>). Genera uno en Panel de Administración → Workers & Colas."

    info "Enrolando worker '${WORKER_NAME}' en ${CONTROL_URL}..."
    PAYLOAD="$(jq -n \
        --arg token "$ENROLL_TOKEN" \
        --arg name "$WORKER_NAME" \
        --arg hostname "$(hostname)" \
        --arg os "linux" \
        --arg arch "$ARCH" \
        --arg distro "$DISTRO" \
        --arg autoProfile "$AUTO_PROFILE" \
        --arg installMode "$MODE" \
        --arg tmpDir "$TMP_DIR" \
        --argjson ramBytes "$((RAM_MB * 1024 * 1024))" \
        --argjson swapBytes "$((SWAP_MB * 1024 * 1024))" \
        --argjson cpuCores "$CPU_CORES" \
        --argjson diskFreeBytes "$((DISK_FREE_MB * 1024 * 1024))" \
        '{
            enrollToken: $token,
            name: $name,
            hostname: $hostname,
            capabilities: {
                os: $os,
                arch: $arch,
                distro: $distro,
                hostname: $hostname,
                ramTotalBytes: $ramBytes,
                swapTotalBytes: $swapBytes,
                cpuCores: $cpuCores,
                tmpDir: $tmpDir,
                diskFreeBytes: $diskFreeBytes,
                autoProfile: $autoProfile,
                installMode: $installMode
            }
        }')"

    ENROLL_RESP="$(curl -fsSL -X POST "${CONTROL_URL}/v1/worker-agent/enroll" \
        -H "Content-Type: application/json" \
        -d "$PAYLOAD")" || fail "Falló el enrollment en ${CONTROL_URL}/v1/worker-agent/enroll"

    WORKER_ID="$(echo "$ENROLL_RESP" | jq -r '.data.workerId // empty')"
    WORKER_TOKEN="$(echo "$ENROLL_RESP" | jq -r '.data.workerToken // empty')"
    [[ -n "$WORKER_ID" && -n "$WORKER_TOKEN" ]] || fail "Respuesta de enrollment inválida: $ENROLL_RESP"

    jq -n \
        --arg controlUrl "$CONTROL_URL" \
        --arg workerId "$WORKER_ID" \
        --arg workerName "$WORKER_NAME" \
        --arg workerToken "$WORKER_TOKEN" \
        --arg tmpDir "$TMP_DIR" \
        --arg installMode "$MODE" \
        '{
            controlUrl: $controlUrl,
            workerId: $workerId,
            workerName: $workerName,
            workerToken: $workerToken,
            tmpDir: $tmpDir,
            installMode: $installMode
        }' > "$CONFIG_FILE"
    chmod 600 "$CONFIG_FILE"
    ok "Worker enrolado (id=${WORKER_ID}). Solo se guardó el token de worker en ${CONFIG_FILE} (0600)."
fi

if [[ "$MODE" != "docker" ]]; then
    chown -R "${WORKER_USER}:${WORKER_USER}" "$CONFIG_DIR" "$STATE_DIR" "$INSTALL_DIR"
    chmod 700 "$CONFIG_DIR"
    chmod 600 "$CONFIG_FILE"
fi

# ── 8. Configurar servicio ──
if [[ "$MODE" == "docker" ]]; then
    docker rm -f "$DOCKER_CONTAINER" 2>/dev/null || true
    docker run -d \
        --name "$DOCKER_CONTAINER" \
        --restart unless-stopped \
        --memory "${RAM_MB}m" \
        -e WORKER_MODE=1 \
        -e WORKER_CONFIG_FILE=/etc/modpack-worker/worker.json \
        -e TMPDIR=/var/lib/modpack-worker/tmp \
        -v "${CONFIG_DIR}:/etc/modpack-worker:ro" \
        -v "${TMP_DIR}:/var/lib/modpack-worker/tmp" \
        "$DOCKER_IMAGE" >/dev/null
    ok "Contenedor ${DOCKER_CONTAINER} iniciado."
    info "Logs: docker logs -f ${DOCKER_CONTAINER}"
else
    if [[ "$MODE" == "binary" ]]; then
        EXEC_START="${INSTALL_DIR}/modpack-worker --config ${CONFIG_FILE}"
        WORK_DIR="${INSTALL_DIR}"
        DENO_ENV_LINE=""
    else
        EXEC_START="/usr/local/bin/deno run --allow-net --allow-read --allow-env --allow-write --allow-ffi --allow-sys --allow-run=df --v8-flags=--max-old-space-size=${V8_MAX_RAM},--expose-gc src/worker/worker-entry.ts --config ${CONFIG_FILE}"
        WORK_DIR="${INSTALL_DIR}/backend"
        DENO_ENV_LINE="Environment=DENO_DIR=${INSTALL_DIR}/.deno_cache"
    fi

    if [[ "$INIT_SYS" == "systemd" ]]; then
        cat > "$SYSTEMD_UNIT" <<EOF
[Unit]
Description=ModpackStore Worker (${WORKER_NAME})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${WORKER_USER}
Group=${WORKER_USER}
WorkingDirectory=${WORK_DIR}
ExecStart=${EXEC_START}
Restart=always
RestartSec=10
TimeoutStopSec=60

Environment=TMPDIR=${TMP_DIR}
Environment=WORKER_CONFIG_FILE=${CONFIG_FILE}
Environment=V8_MAX_MEMORY=${V8_MAX_RAM}
${DENO_ENV_LINE}

# Límites y hardening
MemoryHigh=${MEM_HIGH_MB}M
MemoryMax=${MEM_MAX_MB}M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=${STATE_DIR} ${INSTALL_DIR}

[Install]
WantedBy=multi-user.target
EOF
        systemctl daemon-reload
        systemctl enable modpack-worker >/dev/null
        systemctl restart modpack-worker
        ok "Servicio systemd 'modpack-worker' activo."
        info "Estado: systemctl status modpack-worker"
        info "Logs:   journalctl -u modpack-worker -f"
    elif [[ "$INIT_SYS" == "openrc" ]]; then
        cat > "$OPENRC_UNIT" <<EOF
#!/sbin/openrc-run
name="modpack-worker"
description="ModpackStore Worker"
command_user="${WORKER_USER}:${WORKER_USER}"
directory="${WORK_DIR}"
command="${EXEC_START%% *}"
command_args="${EXEC_START#* }"
command_background="yes"
pidfile="/run/modpack-worker.pid"
export TMPDIR="${TMP_DIR}"
export WORKER_CONFIG_FILE="${CONFIG_FILE}"
export V8_MAX_MEMORY="${V8_MAX_RAM}"

depend() {
    need net
}
EOF
        chmod +x "$OPENRC_UNIT"
        rc-update add modpack-worker default >/dev/null
        rc-service modpack-worker restart
        ok "Servicio OpenRC 'modpack-worker' activo."
    else
        warn "No se detectó systemd ni OpenRC. Ejecuta manualmente:"
        echo "  sudo -u ${WORKER_USER} TMPDIR=${TMP_DIR} WORKER_CONFIG_FILE=${CONFIG_FILE} ${EXEC_START}"
    fi
fi

ok "Instalación completada (${MODE}). Las colas y credenciales en runtime se gestionan desde el Panel de Administración → Workers."
