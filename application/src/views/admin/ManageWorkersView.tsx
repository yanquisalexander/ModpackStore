import React, { useState, useEffect, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import {
    LucideServer,
    LucidePlus,
    LucideRefreshCw,
    LucideCopy,
    LucideCheck,
    LucideMoreVertical,
    LucidePause,
    LucidePlay,
    LucideKeyRound,
    LucideBan,
    LucideTrash2,
    LucideActivity,
    LucideHardDrive,
    LucideCpu,
    LucideShieldAlert,
    LucideLoader,
    LucideClock,
    LucideTerminal,
    LucideFlaskConical,
} from 'lucide-react';
import { toast } from 'sonner';
import { WorkerStressTestsPanel } from '@/components/admin/WorkerStressTestsPanel';
import {
    AdminWorkersService,
    type WorkerRecord,
    type QueueCountsSummary,
    type EnrollmentTokenRecord,
    type CreatedEnrollmentToken,
    type WorkerQueueName,
    type WorkerProfileOverride,
    type WorkerStatus,
    type WorkerEventRecord,
} from '@/services/workers';

const QUEUE_META: Record<WorkerQueueName, { label: string; short: string; sensitive?: boolean }> = {
    'process-modpack-files': { label: 'Procesamiento de archivos', short: 'files' },
    'curseforge-import': { label: 'Importación CurseForge', short: 'curseforge' },
    'backup-operations': { label: 'Backups y restauración', short: 'backup', sensitive: true },
    'worker-stress-test': { label: 'Pruebas de estrés (aislada)', short: 'stress' },
};

const STATUS_STYLE: Record<WorkerStatus, { label: string; className: string }> = {
    online: { label: 'Online', className: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
    idle: { label: 'Libre', className: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
    busy: { label: 'Procesando', className: 'bg-blue-500/15 text-blue-400 border-blue-500/30' },
    paused: { label: 'Pausado', className: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
    draining: { label: 'Drenando', className: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
    offline: { label: 'Offline', className: 'bg-muted text-muted-foreground border-border' },
    revoked: { label: 'Revocado', className: 'bg-destructive/15 text-destructive border-destructive/30' },
};

function formatBytes(bytes?: number | null): string {
    if (!bytes || bytes <= 0) return 'n/a';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

function formatRelativeTime(iso?: string | null): string {
    if (!iso) return 'nunca';
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) return `hace ${diffSec}s`;
    if (diffSec < 3600) return `hace ${Math.floor(diffSec / 60)}m`;
    if (diffSec < 86400) return `hace ${Math.floor(diffSec / 3600)}h`;
    return `hace ${Math.floor(diffSec / 86400)}d`;
}

export const ManageWorkersView: React.FC = () => {
    const [workers, setWorkers] = useState<WorkerRecord[]>([]);
    const [queues, setQueues] = useState<QueueCountsSummary[]>([]);
    const [tokens, setTokens] = useState<EnrollmentTokenRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);

    // Enrollment dialog
    const [enrollOpen, setEnrollOpen] = useState(false);
    const [enrollLabel, setEnrollLabel] = useState('');
    const [enrollQueues, setEnrollQueues] = useState<WorkerQueueName[]>(['process-modpack-files']);
    const [enrollProfile, setEnrollProfile] = useState<WorkerProfileOverride>('auto');
    const [enrollMinutes, setEnrollMinutes] = useState('60');
    const [enrollMaxUses, setEnrollMaxUses] = useState('1');
    const [creatingToken, setCreatingToken] = useState(false);
    const [createdToken, setCreatedToken] = useState<CreatedEnrollmentToken | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    // Confirmations & detail
    const [activeTab, setActiveTab] = useState<'fleet' | 'tokens' | 'stress'>('fleet');
    const [stressLaunchWorkerId, setStressLaunchWorkerId] = useState<string | null>(null);
    const [stressLaunchOpen, setStressLaunchOpen] = useState(false);
    const [pendingBackupToggle, setPendingBackupToggle] = useState<{ worker: WorkerRecord; nextQueues: WorkerQueueName[] } | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<WorkerRecord | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<WorkerRecord | null>(null);
    const [detailTarget, setDetailTarget] = useState<WorkerRecord | null>(null);
    const [detailEvents, setDetailEvents] = useState<WorkerEventRecord[]>([]);
    const [loadingDetail, setLoadingDetail] = useState(false);

    const loadAll = useCallback(async (silent = false) => {
        if (!silent) setRefreshing(true);
        try {
            const [overview, tokenList] = await Promise.all([
                AdminWorkersService.listOverview(),
                AdminWorkersService.listEnrollmentTokens(),
            ]);
            setWorkers(overview.workers);
            setQueues(overview.queues);
            setTokens(tokenList);
        } catch (err) {
            if (!silent) {
                toast.error(err instanceof Error ? err.message : 'Error al cargar workers');
            }
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, []);

    useEffect(() => {
        void loadAll();
        const id = setInterval(() => void loadAll(true), 10_000);
        return () => clearInterval(id);
    }, [loadAll]);

    const copyText = async (value: string, key: string) => {
        await navigator.clipboard.writeText(value);
        setCopiedKey(key);
        toast.success('Copiado al portapapeles');
        setTimeout(() => setCopiedKey(null), 1800);
    };

    const handleCreateToken = async () => {
        if (!enrollLabel.trim()) {
            toast.error('Ingresa una etiqueta para el token');
            return;
        }
        setCreatingToken(true);
        try {
            const created = await AdminWorkersService.createEnrollmentToken({
                label: enrollLabel.trim(),
                presetQueues: enrollQueues,
                presetProfile: enrollProfile,
                expiresInMinutes: Number(enrollMinutes) || 60,
                maxUses: Number(enrollMaxUses) || 1,
            });
            setCreatedToken(created);
            toast.success('Token de enrollment creado');
            void loadAll(true);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Error al crear token');
        } finally {
            setCreatingToken(false);
        }
    };

    const toggleQueueForWorker = async (worker: WorkerRecord, queue: WorkerQueueName) => {
        const has = worker.assignedQueues.includes(queue);
        const nextQueues = has
            ? worker.assignedQueues.filter((q) => q !== queue)
            : [...worker.assignedQueues, queue];

        if (!has && QUEUE_META[queue].sensitive) {
            setPendingBackupToggle({ worker, nextQueues });
            return;
        }

        await applyQueues(worker, nextQueues);
    };

    const applyQueues = async (worker: WorkerRecord, nextQueues: WorkerQueueName[]) => {
        try {
            await AdminWorkersService.updateWorker(worker.id, { assignedQueues: nextQueues });
            toast.success(`Colas actualizadas para ${worker.name}`);
            void loadAll(true);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'No se pudieron actualizar las colas');
        }
    };

    const openDetail = async (worker: WorkerRecord) => {
        setDetailTarget(worker);
        setLoadingDetail(true);
        try {
            const detail = await AdminWorkersService.getDetail(worker.id);
            setDetailEvents(detail.events);
        } catch {
            toast.error('Error al cargar eventos del worker');
        } finally {
            setLoadingDetail(false);
        }
    };

    const onlineCount = workers.filter((w) =>
        w.effectiveStatus === 'online' || w.effectiveStatus === 'idle' || w.effectiveStatus === 'busy'
    ).length;
    const totalWaiting = queues.reduce((s, q) => s + q.waiting, 0);
    const totalActive = queues.reduce((s, q) => s + q.active, 0);
    const offlineCount = workers.filter((w) => w.effectiveStatus === 'offline').length;

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold flex items-center gap-2">
                        <LucideServer className="h-6 w-6 text-primary" />
                        Workers & Colas
                    </h1>
                    <p className="text-sm text-muted-foreground">
                        Enrollment central, asignación de colas en caliente y credenciales entregadas solo en RAM.
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => void loadAll()} disabled={refreshing}>
                        <LucideRefreshCw className={`h-4 w-4 mr-2 ${refreshing ? 'animate-spin' : ''}`} />
                        Actualizar
                    </Button>
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                            setActiveTab('stress');
                            setStressLaunchOpen(true);
                        }}
                    >
                        <LucideFlaskConical className="h-4 w-4 mr-2" />
                        Stress Test
                    </Button>
                    <Button
                        size="sm"
                        onClick={() => {
                            setCreatedToken(null);
                            setEnrollLabel('');
                            setEnrollOpen(true);
                        }}
                    >
                        <LucidePlus className="h-4 w-4 mr-2" />
                        Enrolar worker
                    </Button>
                </div>
            </div>

            {/* KPI Summary */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <Card>
                    <CardContent className="p-4 flex items-center justify-between">
                        <div>
                            <p className="text-xs text-muted-foreground">Workers activos</p>
                            <p className="text-2xl font-bold">{onlineCount} / {workers.length}</p>
                        </div>
                        <LucideServer className="h-5 w-5 text-emerald-400" />
                    </CardContent>
                </Card>
                <Card>
                    <CardContent className="p-4 flex items-center justify-between">
                        <div>
                            <p className="text-xs text-muted-foreground">Jobs en espera</p>
                            <p className="text-2xl font-bold">{totalWaiting}</p>
                        </div>
                        <LucideClock className="h-5 w-5 text-amber-400" />
                    </CardContent>
                </Card>
                <Card>
                    <CardContent className="p-4 flex items-center justify-between">
                        <div>
                            <p className="text-xs text-muted-foreground">Jobs en ejecución</p>
                            <p className="text-2xl font-bold">{totalActive}</p>
                        </div>
                        <LucideActivity className="h-5 w-5 text-blue-400" />
                    </CardContent>
                </Card>
                <Card>
                    <CardContent className="p-4 flex items-center justify-between">
                        <div>
                            <p className="text-xs text-muted-foreground">Offline</p>
                            <p className="text-2xl font-bold">{offlineCount}</p>
                        </div>
                        <LucideShieldAlert className={`h-5 w-5 ${offlineCount > 0 ? 'text-amber-400' : 'text-muted-foreground'}`} />
                    </CardContent>
                </Card>
            </div>

            {/* Queue Counts Bar */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                {queues.map((q) => (
                    <Card key={q.queue}>
                        <CardContent className="p-4 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-medium text-sm">{QUEUE_META[q.queue]?.label ?? q.queue}</span>
                                <Badge variant="outline" className="text-[11px] font-mono">{q.queue}</Badge>
                            </div>
                            <div className="flex items-center gap-4 text-xs text-muted-foreground">
                                <span>Esperando: <strong className="text-foreground">{q.waiting}</strong></span>
                                <span>Activos: <strong className="text-blue-400">{q.active}</strong></span>
                                <span>Fallidos: <strong className={q.failed > 0 ? 'text-destructive' : 'text-foreground'}>{q.failed}</strong></span>
                            </div>
                        </CardContent>
                    </Card>
                ))}
            </div>

            <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as 'fleet' | 'tokens' | 'stress')}>
                <TabsList>
                    <TabsTrigger value="fleet">Flota ({workers.length})</TabsTrigger>
                    <TabsTrigger value="stress">Stress Tests</TabsTrigger>
                    <TabsTrigger value="tokens">
                        Tokens de enrollment ({tokens.filter((t) => t.state === 'active').length} activos)
                    </TabsTrigger>
                </TabsList>

                <TabsContent value="fleet" className="mt-4">
                    <Card>
                        <CardContent className="p-0">
                            {loading ? (
                                <div className="p-10 flex items-center justify-center gap-2 text-muted-foreground">
                                    <LucideLoader className="h-4 w-4 animate-spin" /> Cargando workers...
                                </div>
                            ) : workers.length === 0 ? (
                                <div className="p-10 text-center space-y-3">
                                    <LucideServer className="h-10 w-10 mx-auto text-muted-foreground" />
                                    <p className="font-medium">Aún no hay workers enrolados</p>
                                    <p className="text-sm text-muted-foreground">
                                        Genera un token de un solo uso y ejecuta el instalador Linux en tu VPS.
                                    </p>
                                    <Button size="sm" onClick={() => setEnrollOpen(true)}>
                                        <LucidePlus className="h-4 w-4 mr-2" /> Enrolar primer worker
                                    </Button>
                                </div>
                            ) : (
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Worker</TableHead>
                                            <TableHead>Estado</TableHead>
                                            <TableHead>Recursos & Perfil</TableHead>
                                            <TableHead>Colas asignadas</TableHead>
                                            <TableHead className="text-right">Acciones</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {workers.map((w) => {
                                            const st = STATUS_STYLE[w.effectiveStatus] ?? STATUS_STYLE.offline;
                                            const ramTotal = w.telemetry?.sysTotal || w.capabilities?.ramTotalBytes || 0;
                                            const ramUsed = w.telemetry?.rss || (ramTotal && w.telemetry?.sysFree ? ramTotal - w.telemetry.sysFree : 0);
                                            const ramPct = ramTotal > 0 ? Math.min(100, Math.round((ramUsed / ramTotal) * 100)) : 0;
                                            const isRevoked = w.effectiveStatus === 'revoked';

                                            return (
                                                <TableRow key={w.id}>
                                                    <TableCell>
                                                        <div className="space-y-0.5">
                                                            <div className="font-medium flex items-center gap-2">
                                                                {w.name}
                                                                {w.capabilities?.installMode && (
                                                                    <Badge variant="outline" className="text-[10px] uppercase">
                                                                        {w.capabilities.installMode}
                                                                    </Badge>
                                                                )}
                                                            </div>
                                                            <div className="text-xs text-muted-foreground font-mono">
                                                                {w.hostname || w.tokenPrefix} · {w.ipAddress || 'sin IP'}
                                                            </div>
                                                            <div className="text-[11px] text-muted-foreground">
                                                                {w.capabilities?.distro || 'Linux'} ({w.capabilities?.arch || '?'}) · v{w.capabilities?.workerVersion || '?'}
                                                            </div>
                                                        </div>
                                                    </TableCell>
                                                    <TableCell>
                                                        <div className="space-y-1">
                                                            <Badge variant="outline" className={st.className}>
                                                                {st.label}
                                                            </Badge>
                                                            <div className="text-[11px] text-muted-foreground">
                                                                {formatRelativeTime(w.lastHeartbeatAt)}
                                                            </div>
                                                            {w.telemetry?.activeJobId && (
                                                                <div className="text-[11px] font-mono text-blue-400 truncate max-w-[140px]">
                                                                    {w.telemetry.activeQueue}: {w.telemetry.activeJobId}
                                                                </div>
                                                            )}
                                                        </div>
                                                    </TableCell>
                                                    <TableCell>
                                                        <div className="space-y-1.5 min-w-[170px]">
                                                            <div className="flex items-center justify-between text-xs">
                                                                <span className="flex items-center gap-1 text-muted-foreground">
                                                                    <LucideCpu className="h-3 w-3" />
                                                                    {w.telemetry?.profileName || w.capabilities?.autoProfile || 'auto'}
                                                                    {w.profileOverride !== 'auto' && ' (override)'}
                                                                </span>
                                                                <span className="font-mono">{formatBytes(ramUsed)} / {formatBytes(ramTotal)}</span>
                                                            </div>
                                                            <Progress value={ramPct} className="h-1.5" />
                                                            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                                                                <span className="flex items-center gap-1">
                                                                    <LucideHardDrive className="h-3 w-3" />
                                                                    {formatBytes(w.telemetry?.diskFree ?? w.capabilities?.diskFreeBytes)}
                                                                </span>
                                                                <span>
                                                                    {w.telemetry?.completedSession ?? 0} ok / {w.telemetry?.failedSession ?? 0} err
                                                                </span>
                                                            </div>
                                                        </div>
                                                    </TableCell>
                                                    <TableCell>
                                                        <div className="flex flex-wrap gap-1.5">
                                                            {(Object.keys(QUEUE_META) as WorkerQueueName[]).map((q) => {
                                                                const assigned = w.assignedQueues.includes(q);
                                                                const active = w.activeQueues.includes(q);
                                                                return (
                                                                    <button
                                                                        key={q}
                                                                        type="button"
                                                                        disabled={isRevoked}
                                                                        onClick={() => void toggleQueueForWorker(w, q)}
                                                                        className={`text-xs px-2 py-1 rounded border transition-colors ${
                                                                            assigned
                                                                                ? 'bg-primary/15 text-primary border-primary/40 hover:bg-primary/25'
                                                                                : 'bg-muted/30 text-muted-foreground border-border hover:bg-muted'
                                                                        } ${isRevoked ? 'opacity-40 cursor-not-allowed' : ''}`}
                                                                        title={assigned ? (active ? 'Activa en worker' : 'Asignada (sincronizando...)') : 'Clic para asignar'}
                                                                    >
                                                                        {QUEUE_META[q].short}
                                                                        {assigned && !active && ' •'}
                                                                    </button>
                                                                );
                                                            })}
                                                        </div>
                                                    </TableCell>
                                                    <TableCell className="text-right">
                                                        <DropdownMenu>
                                                            <DropdownMenuTrigger asChild>
                                                                <Button variant="ghost" size="icon">
                                                                    <LucideMoreVertical className="h-4 w-4" />
                                                                </Button>
                                                            </DropdownMenuTrigger>
                                                            <DropdownMenuContent align="end">
                                                                <DropdownMenuItem onClick={() => void openDetail(w)}>
                                                                    <LucideActivity className="h-4 w-4 mr-2" /> Ver eventos
                                                                </DropdownMenuItem>
                                                                {!isRevoked && (
                                                                    <>
                                                                        <DropdownMenuItem
                                                                            onClick={() => {
                                                                                setActiveTab('stress');
                                                                                setStressLaunchWorkerId(w.id);
                                                                            }}
                                                                        >
                                                                            <LucideFlaskConical className="h-4 w-4 mr-2" /> Ejecutar stress test
                                                                        </DropdownMenuItem>
                                                                        <DropdownMenuItem
                                                                            onClick={() =>
                                                                                void AdminWorkersService.updateWorker(w.id, {
                                                                                    desiredState: w.desiredState === 'paused' ? 'active' : 'paused',
                                                                                }).then(() => {
                                                                                    toast.success(w.desiredState === 'paused' ? 'Worker reanudado' : 'Worker pausado');
                                                                                    void loadAll(true);
                                                                                })
                                                                            }
                                                                        >
                                                                            {w.desiredState === 'paused' ? (
                                                                                <><LucidePlay className="h-4 w-4 mr-2" /> Reanudar</>
                                                                            ) : (
                                                                                <><LucidePause className="h-4 w-4 mr-2" /> Pausar</>
                                                                            )}
                                                                        </DropdownMenuItem>
                                                                        <DropdownMenuItem
                                                                            onClick={() =>
                                                                                void AdminWorkersService.updateWorker(w.id, {
                                                                                    desiredState: 'draining',
                                                                                }).then(() => {
                                                                                    toast.success('Worker puesto en modo drain');
                                                                                    void loadAll(true);
                                                                                })
                                                                            }
                                                                        >
                                                                            <LucideClock className="h-4 w-4 mr-2" /> Drenar
                                                                        </DropdownMenuItem>
                                                                        <DropdownMenuItem
                                                                            onClick={() =>
                                                                                void AdminWorkersService.rotateCredentials(w.id).then(() => {
                                                                                    toast.success('Rotación de credenciales solicitada');
                                                                                    void loadAll(true);
                                                                                })
                                                                            }
                                                                        >
                                                                            <LucideKeyRound className="h-4 w-4 mr-2" /> Rotar credenciales
                                                                        </DropdownMenuItem>
                                                                        <DropdownMenuSeparator />
                                                                        <DropdownMenuItem
                                                                            className="text-destructive"
                                                                            onClick={() => setRevokeTarget(w)}
                                                                        >
                                                                            <LucideBan className="h-4 w-4 mr-2" /> Revocar acceso
                                                                        </DropdownMenuItem>
                                                                    </>
                                                                )}
                                                                {isRevoked && (
                                                                    <DropdownMenuItem
                                                                        className="text-destructive"
                                                                        onClick={() => setDeleteTarget(w)}
                                                                    >
                                                                        <LucideTrash2 className="h-4 w-4 mr-2" /> Eliminar registro
                                                                    </DropdownMenuItem>
                                                                )}
                                                            </DropdownMenuContent>
                                                        </DropdownMenu>
                                                    </TableCell>
                                                </TableRow>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                            )}
                        </CardContent>
                    </Card>
                </TabsContent>

                <TabsContent value="stress" className="mt-4">
                    <WorkerStressTestsPanel
                        workers={workers}
                        launchTargetWorkerId={stressLaunchWorkerId}
                        onLaunchConsumed={() => setStressLaunchWorkerId(null)}
                        externalLaunchOpen={stressLaunchOpen}
                        onExternalLaunchClose={() => setStressLaunchOpen(false)}
                    />
                </TabsContent>

                <TabsContent value="tokens" className="mt-4">
                    <Card>
                        <CardHeader className="pb-3">
                            <CardTitle className="text-base">Tokens de enrollment</CardTitle>
                            <CardDescription>
                                Los tokens completos solo se muestran una vez al crearlos.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="p-0">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Etiqueta</TableHead>
                                        <TableHead>Prefijo</TableHead>
                                        <TableHead>Colas iniciales</TableHead>
                                        <TableHead>Uso</TableHead>
                                        <TableHead>Estado</TableHead>
                                        <TableHead className="text-right">Acciones</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {tokens.length === 0 ? (
                                        <TableRow>
                                            <TableCell colSpan={6} className="text-center text-muted-foreground py-8">
                                                Sin tokens generados todavía.
                                            </TableCell>
                                        </TableRow>
                                    ) : (
                                        tokens.map((t) => (
                                            <TableRow key={t.id}>
                                                <TableCell className="font-medium">{t.label}</TableCell>
                                                <TableCell className="font-mono text-xs">mpe_{t.prefix}_***</TableCell>
                                                <TableCell>
                                                    <div className="flex flex-wrap gap-1">
                                                        {t.presetQueues.length > 0 ? t.presetQueues.map((q) => (
                                                            <Badge key={q} variant="outline" className="text-[10px]">
                                                                {QUEUE_META[q]?.short ?? q}
                                                            </Badge>
                                                        )) : (
                                                            <span className="text-xs text-muted-foreground">ninguna</span>
                                                        )}
                                                    </div>
                                                </TableCell>
                                                <TableCell className="text-xs">{t.useCount} / {t.maxUses}</TableCell>
                                                <TableCell>
                                                    <Badge variant="outline" className={
                                                        t.state === 'active'
                                                            ? 'bg-emerald-500/15 text-emerald-400'
                                                            : 'text-muted-foreground'
                                                    }>
                                                        {t.state}
                                                    </Badge>
                                                </TableCell>
                                                <TableCell className="text-right">
                                                    {t.state === 'active' && (
                                                        <Button
                                                            variant="ghost"
                                                            size="sm"
                                                            className="text-destructive"
                                                            onClick={() =>
                                                                void AdminWorkersService.revokeEnrollmentToken(t.id).then(() => {
                                                                    toast.success('Token revocado');
                                                                    void loadAll(true);
                                                                })
                                                            }
                                                        >
                                                            Revocar
                                                        </Button>
                                                    )}
                                                </TableCell>
                                            </TableRow>
                                        ))
                                    )}
                                </TableBody>
                            </Table>
                        </CardContent>
                    </Card>
                </TabsContent>
            </Tabs>

            {/* Enrollment Dialog */}
            <Dialog open={enrollOpen} onOpenChange={setEnrollOpen}>
                <DialogContent className="max-w-xl">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <LucideTerminal className="h-5 w-5 text-primary" />
                            {createdToken ? 'Comando de instalación listo' : 'Enrolar nuevo worker Linux'}
                        </DialogTitle>
                        <DialogDescription>
                            {createdToken
                                ? 'Copia este comando ahora. El token no se volverá a mostrar.'
                                : 'Genera un token temporal de un solo uso para instalar y registrar el worker.'}
                        </DialogDescription>
                    </DialogHeader>

                    {!createdToken ? (
                        <div className="space-y-4">
                            <div className="space-y-1.5">
                                <Label htmlFor="enroll-label">Etiqueta del nodo</Label>
                                <Input
                                    id="enroll-label"
                                    placeholder="ej. vps-hetzner-512mb"
                                    value={enrollLabel}
                                    onChange={(e) => setEnrollLabel(e.target.value)}
                                />
                            </div>

                            <div className="space-y-2">
                                <Label>Colas iniciales</Label>
                                {(Object.keys(QUEUE_META) as WorkerQueueName[]).map((q) => (
                                    <label key={q} className="flex items-center gap-2 text-sm cursor-pointer">
                                        <Checkbox
                                            checked={enrollQueues.includes(q)}
                                            onCheckedChange={(checked) => {
                                                setEnrollQueues((prev) =>
                                                    checked ? [...prev, q] : prev.filter((item) => item !== q),
                                                );
                                            }}
                                        />
                                        <span>{QUEUE_META[q].label}</span>
                                        <span className="text-xs font-mono text-muted-foreground">({q})</span>
                                        {QUEUE_META[q].sensitive && (
                                            <Badge variant="outline" className="text-[10px] text-amber-400 border-amber-500/30">
                                                privilegiada
                                            </Badge>
                                        )}
                                    </label>
                                ))}
                            </div>

                            <div className="grid grid-cols-3 gap-3">
                                <div className="space-y-1.5">
                                    <Label>Perfil</Label>
                                    <Select value={enrollProfile} onValueChange={(v) => setEnrollProfile(v as WorkerProfileOverride)}>
                                        <SelectTrigger><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="auto">Auto</SelectItem>
                                            <SelectItem value="survival">Survival</SelectItem>
                                            <SelectItem value="small">Small</SelectItem>
                                            <SelectItem value="standard">Standard</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="enroll-exp">Expira (min)</Label>
                                    <Input
                                        id="enroll-exp"
                                        type="number"
                                        min={5}
                                        value={enrollMinutes}
                                        onChange={(e) => setEnrollMinutes(e.target.value)}
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="enroll-uses">Usos máx.</Label>
                                    <Input
                                        id="enroll-uses"
                                        type="number"
                                        min={1}
                                        value={enrollMaxUses}
                                        onChange={(e) => setEnrollMaxUses(e.target.value)}
                                    />
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="space-y-4">
                            <div className="space-y-1.5">
                                <Label>Instalación nativa (binario precompilado o tarball auto)</Label>
                                <div className="flex gap-2">
                                    <pre className="flex-1 bg-muted p-3 rounded text-xs overflow-x-auto whitespace-pre-wrap break-all">
                                        {createdToken.installCommand}
                                    </pre>
                                    <Button
                                        variant="outline"
                                        size="icon"
                                        onClick={() => void copyText(createdToken.installCommand, 'native')}
                                    >
                                        {copiedKey === 'native' ? <LucideCheck className="h-4 w-4 text-emerald-400" /> : <LucideCopy className="h-4 w-4" />}
                                    </Button>
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <Label>Instalación con Docker</Label>
                                <div className="flex gap-2">
                                    <pre className="flex-1 bg-muted p-3 rounded text-xs overflow-x-auto whitespace-pre-wrap break-all">
                                        {createdToken.installDockerCommand}
                                    </pre>
                                    <Button
                                        variant="outline"
                                        size="icon"
                                        onClick={() => void copyText(createdToken.installDockerCommand, 'docker')}
                                    >
                                        {copiedKey === 'docker' ? <LucideCheck className="h-4 w-4 text-emerald-400" /> : <LucideCopy className="h-4 w-4" />}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    )}

                    <DialogFooter>
                        {!createdToken ? (
                            <>
                                <Button variant="outline" onClick={() => setEnrollOpen(false)}>Cancelar</Button>
                                <Button onClick={() => void handleCreateToken()} disabled={creatingToken}>
                                    {creatingToken && <LucideLoader className="h-4 w-4 mr-2 animate-spin" />}
                                    Generar token
                                </Button>
                            </>
                        ) : (
                            <Button onClick={() => setEnrollOpen(false)}>Listo</Button>
                        )}
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Detail / Events Dialog */}
            <Dialog open={!!detailTarget} onOpenChange={(open) => !open && setDetailTarget(null)}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle>Eventos: {detailTarget?.name}</DialogTitle>
                        <DialogDescription>
                            Historial reciente de enrollment, colas, credenciales y alertas.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2 max-h-80 overflow-y-auto">
                        {loadingDetail ? (
                            <div className="py-6 text-center text-muted-foreground">Cargando eventos...</div>
                        ) : detailEvents.length === 0 ? (
                            <div className="py-6 text-center text-muted-foreground">Sin eventos registrados.</div>
                        ) : (
                            detailEvents.map((ev) => (
                                <div key={ev.id} className="border rounded p-2.5 text-xs space-y-1">
                                    <div className="flex items-center justify-between">
                                        <Badge variant="outline" className="font-mono text-[10px]">{ev.type}</Badge>
                                        <span className="text-muted-foreground">{formatRelativeTime(ev.createdAt)}</span>
                                    </div>
                                    <p>{ev.message}</p>
                                </div>
                            ))
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {/* Confirm Backup Queue */}
            <AlertDialog open={!!pendingBackupToggle} onOpenChange={(open) => !open && setPendingBackupToggle(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>¿Habilitar cola de backups?</AlertDialogTitle>
                        <AlertDialogDescription>
                            La cola <code>backup-operations</code> exporta e importa tablas completas de la base de datos.
                            Habilítala únicamente en workers de confianza con suficiente espacio temporal en disco.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => {
                                if (pendingBackupToggle) {
                                    void applyQueues(pendingBackupToggle.worker, pendingBackupToggle.nextQueues);
                                }
                                setPendingBackupToggle(null);
                            }}
                        >
                            Habilitar backups
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Confirm Revoke */}
            <AlertDialog open={!!revokeTarget} onOpenChange={(open) => !open && setRevokeTarget(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>¿Revocar acceso de {revokeTarget?.name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            El worker dejará de recibir heartbeats y credenciales, drenará su tarea activa y borrará los secretos de memoria.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            onClick={() => {
                                if (revokeTarget) {
                                    void AdminWorkersService.revokeWorker(revokeTarget.id).then(() => {
                                        toast.success('Worker revocado');
                                        void loadAll(true);
                                    });
                                }
                                setRevokeTarget(null);
                            }}
                        >
                            Revocar
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Confirm Delete */}
            <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>¿Eliminar {deleteTarget?.name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                            Esta acción elimina el registro y su historial de eventos de forma permanente.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancelar</AlertDialogCancel>
                        <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            onClick={() => {
                                if (deleteTarget) {
                                    void AdminWorkersService.deleteWorker(deleteTarget.id).then(() => {
                                        toast.success('Worker eliminado');
                                        void loadAll(true);
                                    });
                                }
                                setDeleteTarget(null);
                            }}
                        >
                            Eliminar
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
};
