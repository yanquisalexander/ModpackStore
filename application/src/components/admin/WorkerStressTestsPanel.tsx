import React, { useState, useEffect, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Progress } from '@/components/ui/progress';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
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
    LucideFlaskConical,
    LucideLoader,
    LucidePlay,
    LucideSquare,
    LucideTrash2,
    LucideEye,
    LucideCheckCircle2,
    LucideAlertTriangle,
    LucideXCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import {
    AdminWorkersService,
    type WorkerRecord,
    type StressRunRecord,
    type StressPresetMeta,
    type StressPresetName,
    type StressScenarioName,
    type StressRunStatus,
} from '@/services/workers';

const SCENARIO_LABELS: Record<StressScenarioName, string> = {
    cpu_hash: 'CPU / SHA-1',
    disk_io: 'Disco I/O',
    memory_pressure: 'Presión RAM',
    zip_microbatch: 'ZIP micro-lotes',
    r2_multipart: 'R2 Multipart (temp-stress/)',
};

const RUN_STATUS_STYLE: Record<StressRunStatus, { label: string; className: string }> = {
    pending: { label: 'En espera', className: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
    running: { label: 'Corriendo', className: 'bg-blue-500/15 text-blue-400 border-blue-500/30' },
    completed: { label: 'Completado', className: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' },
    warning: { label: 'Advertencia', className: 'bg-amber-500/15 text-amber-400 border-amber-500/30' },
    failed: { label: 'Falló', className: 'bg-destructive/15 text-destructive border-destructive/30' },
    aborted_safety: { label: 'Abortado (seguridad)', className: 'bg-destructive/15 text-destructive border-destructive/30' },
    cancelled: { label: 'Cancelado', className: 'bg-muted text-muted-foreground border-border' },
};

function formatBytes(bytes?: number | null): string {
    if (!bytes || bytes <= 0) return 'n/a';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

function formatDuration(ms?: number): string {
    if (!ms || ms <= 0) return '-';
    if (ms < 1000) return `${ms} ms`;
    return `${(ms / 1000).toFixed(1)} s`;
}

interface Props {
    workers: WorkerRecord[];
    launchTargetWorkerId?: string | null;
    onLaunchConsumed?: () => void;
    externalLaunchOpen?: boolean;
    onExternalLaunchClose?: () => void;
}

export const WorkerStressTestsPanel: React.FC<Props> = ({
    workers,
    launchTargetWorkerId,
    onLaunchConsumed,
    externalLaunchOpen,
    onExternalLaunchClose,
}) => {
    const [runs, setRuns] = useState<StressRunRecord[]>([]);
    const [presets, setPresets] = useState<StressPresetMeta[]>([]);
    const [loading, setLoading] = useState(true);

    // Launch dialog
    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<'targeted' | 'fleet'>('targeted');
    const [targetWorkerId, setTargetWorkerId] = useState<string>('');
    const [preset, setPreset] = useState<StressPresetName>('smoke');
    const [customScenarios, setCustomScenarios] = useState<StressScenarioName[]>(['cpu_hash', 'disk_io', 'memory_pressure']);
    const [customMemMB, setCustomMemMB] = useState('32');
    const [customDiskMB, setCustomDiskMB] = useState('16');
    const [customZipEntries, setCustomZipEntries] = useState('40');
    const [customR2MB, setCustomR2MB] = useState('6');
    const [customJobCount, setCustomJobCount] = useState('10');
    const [submitting, setSubmitting] = useState(false);

    // Detail dialog
    const [selectedRun, setSelectedRun] = useState<StressRunRecord | null>(null);

    const loadRuns = useCallback(async (silent = false) => {
        try {
            const data = await AdminWorkersService.listStressTests();
            setRuns(data.runs);
            setPresets(data.presets);
            setSelectedRun((prev) => prev ? data.runs.find((r) => r.id === prev.id) ?? prev : null);
        } catch (err) {
            if (!silent) toast.error(err instanceof Error ? err.message : 'Error al cargar pruebas de estrés');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void loadRuns();
    }, [loadRuns]);

    // Polling rápido (3s) solo cuando hay runs activos
    useEffect(() => {
        const hasActive = runs.some((r) => r.status === 'pending' || r.status === 'running');
        if (!hasActive) return;
        const id = setInterval(() => void loadRuns(true), 3_000);
        return () => clearInterval(id);
    }, [runs, loadRuns]);

    // Abrir modal pre-seleccionando worker desde la tabla principal
    useEffect(() => {
        if (launchTargetWorkerId) {
            setMode('targeted');
            setTargetWorkerId(launchTargetWorkerId);
            setPreset('smoke');
            setOpen(true);
            onLaunchConsumed?.();
        }
    }, [launchTargetWorkerId, onLaunchConsumed]);

    useEffect(() => {
        if (externalLaunchOpen) {
            if (!targetWorkerId && workers.length > 0) {
                setTargetWorkerId(workers.find((w) => w.effectiveStatus !== 'revoked')?.id ?? '');
            }
            setOpen(true);
            onExternalLaunchClose?.();
        }
    }, [externalLaunchOpen, workers, targetWorkerId, onExternalLaunchClose]);

    const handleLaunch = async () => {
        if (mode === 'targeted' && !targetWorkerId) {
            toast.error('Selecciona un worker destino');
            return;
        }
        setSubmitting(true);
        try {
            const config = preset === 'custom'
                ? {
                    scenarios: customScenarios,
                    targetMemMB: Number(customMemMB) || 32,
                    diskFileMB: Number(customDiskMB) || 16,
                    zipEntries: Number(customZipEntries) || 30,
                    r2FileMB: Number(customR2MB) || 0,
                    jobCount: Number(customJobCount) || 10,
                    abortOnPressure: true,
                }
                : undefined;

            const created = await AdminWorkersService.createStressTest({
                mode,
                targetWorkerId: mode === 'targeted' ? targetWorkerId : null,
                preset,
                config,
            });
            toast.success(
                mode === 'fleet'
                    ? `Ráfaga encolada (${created.config.jobCount} jobs)`
                    : 'Prueba de estrés enviada (iniciará en el siguiente heartbeat)',
            );
            setOpen(false);
            void loadRuns(true);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'No se pudo iniciar la prueba');
        } finally {
            setSubmitting(false);
        }
    };

    const activePresetMeta = presets.find((p) => p.id === preset);
    const workerNameById = new Map(workers.map((w) => [w.id, w.name]));

    return (
        <div className="space-y-4">
            <Card>
                <CardHeader className="flex flex-row items-center justify-between pb-3">
                    <div>
                        <CardTitle className="text-base flex items-center gap-2">
                            <LucideFlaskConical className="h-4 w-4 text-primary" />
                            Pruebas de estrés y benchmark
                        </CardTitle>
                        <CardDescription>
                            Aisladas de producción: usan prefijos <code>stress_</code> y <code>temp-stress/</code> con limpieza automática y circuit breakers anti-OOM.
                        </CardDescription>
                    </div>
                    <Button
                        size="sm"
                        onClick={() => {
                            if (!targetWorkerId && workers.length > 0) {
                                setTargetWorkerId(workers.find((w) => w.effectiveStatus !== 'revoked')?.id ?? '');
                            }
                            setOpen(true);
                        }}
                    >
                        <LucidePlay className="h-4 w-4 mr-2" />
                        Nueva prueba
                    </Button>
                </CardHeader>
                <CardContent className="p-0">
                    {loading ? (
                        <div className="p-8 flex items-center justify-center gap-2 text-muted-foreground">
                            <LucideLoader className="h-4 w-4 animate-spin" /> Cargando historial...
                        </div>
                    ) : runs.length === 0 ? (
                        <div className="p-8 text-center text-sm text-muted-foreground">
                            Aún no se han ejecutado pruebas de estrés.
                        </div>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Destino</TableHead>
                                    <TableHead>Preset</TableHead>
                                    <TableHead>Estado / Progreso</TableHead>
                                    <TableHead>Veredicto</TableHead>
                                    <TableHead>Pico RSS / Duración</TableHead>
                                    <TableHead className="text-right">Acciones</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {runs.map((r) => {
                                    const st = RUN_STATUS_STYLE[r.status] ?? RUN_STATUS_STYLE.pending;
                                    const isActive = r.status === 'pending' || r.status === 'running';
                                    return (
                                        <TableRow key={r.id}>
                                            <TableCell>
                                                <div className="space-y-0.5">
                                                    <div className="font-medium text-sm">
                                                        {r.mode === 'fleet'
                                                            ? `Flota (${r.config.jobCount} jobs)`
                                                            : (r.targetWorkerId ? workerNameById.get(r.targetWorkerId) ?? r.targetWorkerId.slice(0, 8) : 'N/A')}
                                                    </div>
                                                    <div className="text-[11px] font-mono text-muted-foreground">
                                                        {r.id.slice(0, 8)} · {r.mode}
                                                    </div>
                                                </div>
                                            </TableCell>
                                            <TableCell>
                                                <Badge variant="outline" className="text-xs font-mono">{r.preset}</Badge>
                                            </TableCell>
                                            <TableCell>
                                                <div className="space-y-1 min-w-[150px]">
                                                    <Badge variant="outline" className={st.className}>{st.label}</Badge>
                                                    {isActive && (
                                                        <div className="space-y-0.5">
                                                            <Progress value={r.progress} className="h-1.5" />
                                                            <div className="text-[10px] text-muted-foreground font-mono">
                                                                {r.progress}% · {r.currentStep || '...'}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            </TableCell>
                                            <TableCell>
                                                {r.verdict === 'pass' && (
                                                    <Badge variant="outline" className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30 gap-1">
                                                        <LucideCheckCircle2 className="h-3 w-3" /> PASS
                                                    </Badge>
                                                )}
                                                {r.verdict === 'warning' && (
                                                    <Badge variant="outline" className="bg-amber-500/15 text-amber-400 border-amber-500/30 gap-1">
                                                        <LucideAlertTriangle className="h-3 w-3" /> WARN
                                                    </Badge>
                                                )}
                                                {r.verdict === 'fail' && (
                                                    <Badge variant="outline" className="bg-destructive/15 text-destructive border-destructive/30 gap-1">
                                                        <LucideXCircle className="h-3 w-3" /> FAIL
                                                    </Badge>
                                                )}
                                                {!r.verdict && <span className="text-xs text-muted-foreground">-</span>}
                                            </TableCell>
                                            <TableCell className="text-xs font-mono">
                                                <div>{formatBytes(r.results?.peakRssBytes)}</div>
                                                <div className="text-muted-foreground">{formatDuration(r.results?.durationMs)}</div>
                                            </TableCell>
                                            <TableCell className="text-right">
                                                <div className="flex justify-end gap-1">
                                                    <Button variant="ghost" size="icon" onClick={() => setSelectedRun(r)} title="Ver reporte">
                                                        <LucideEye className="h-4 w-4" />
                                                    </Button>
                                                    {isActive ? (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            className="text-amber-400"
                                                            title="Cancelar"
                                                            onClick={() =>
                                                                void AdminWorkersService.cancelStressTest(r.id).then(() => {
                                                                    toast.success('Cancelación solicitada');
                                                                    void loadRuns(true);
                                                                })
                                                            }
                                                        >
                                                            <LucideSquare className="h-4 w-4" />
                                                        </Button>
                                                    ) : (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            className="text-destructive"
                                                            title="Eliminar"
                                                            onClick={() =>
                                                                void AdminWorkersService.deleteStressTest(r.id).then(() => {
                                                                    toast.success('Registro eliminado');
                                                                    void loadRuns(true);
                                                                })
                                                            }
                                                        >
                                                            <LucideTrash2 className="h-4 w-4" />
                                                        </Button>
                                                    )}
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>

            {/* Launch Dialog */}
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <LucideFlaskConical className="h-5 w-5 text-primary" />
                            Lanzar prueba de estrés
                        </DialogTitle>
                        <DialogDescription>
                            Evalúa estabilidad bajo carga sin afectar datos reales ni colas de producción.
                        </DialogDescription>
                    </DialogHeader>

                    <div className="space-y-4">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1.5">
                                <Label>Modo</Label>
                                <Select value={mode} onValueChange={(v) => {
                                    const m = v as 'targeted' | 'fleet';
                                    setMode(m);
                                    if (m === 'fleet') setPreset('fleet_burst');
                                    else if (preset === 'fleet_burst') setPreset('smoke');
                                }}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="targeted">Worker específico</SelectItem>
                                        <SelectItem value="fleet">Flota (cola worker-stress-test)</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1.5">
                                <Label>Preset</Label>
                                <Select value={preset} onValueChange={(v) => setPreset(v as StressPresetName)}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="smoke">Quick Smoke</SelectItem>
                                        <SelectItem value="survival">Low-RAM Survival</SelectItem>
                                        <SelectItem value="r2_multipart">R2 Multipart Check</SelectItem>
                                        {mode === 'fleet' && <SelectItem value="fleet_burst">Fleet Burst</SelectItem>}
                                        <SelectItem value="custom">Custom</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        {mode === 'targeted' ? (
                            <div className="space-y-1.5">
                                <Label>Worker destino</Label>
                                <Select value={targetWorkerId} onValueChange={setTargetWorkerId}>
                                    <SelectTrigger><SelectValue placeholder="Selecciona un worker" /></SelectTrigger>
                                    <SelectContent>
                                        {workers.filter((w) => w.effectiveStatus !== 'revoked').map((w) => (
                                            <SelectItem key={w.id} value={w.id}>
                                                {w.name} ({w.effectiveStatus})
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        ) : (
                            <div className="text-xs text-muted-foreground rounded border p-2.5 bg-muted/30">
                                Los jobs sintéticos se encolarán en <code>worker-stress-test</code>. Asegúrate de tener esa cola asignada en al menos un worker activo.
                            </div>
                        )}

                        {activePresetMeta && preset !== 'custom' && (
                            <div className="text-xs text-muted-foreground rounded border p-2.5 bg-muted/30 space-y-1">
                                <p>{activePresetMeta.description}</p>
                                <p className="font-mono text-[11px]">
                                    Escenarios: {activePresetMeta.config.scenarios.join(', ')}
                                </p>
                            </div>
                        )}

                        {preset === 'custom' && (
                            <div className="space-y-3 border rounded p-3">
                                <div className="space-y-1.5">
                                    <Label className="text-xs">Escenarios</Label>
                                    <div className="grid grid-cols-2 gap-2">
                                        {(Object.keys(SCENARIO_LABELS) as StressScenarioName[]).map((s) => (
                                            <label key={s} className="flex items-center gap-2 text-xs cursor-pointer">
                                                <Checkbox
                                                    checked={customScenarios.includes(s)}
                                                    onCheckedChange={(checked) => {
                                                        setCustomScenarios((prev) =>
                                                            checked ? [...prev, s] : prev.filter((x) => x !== s),
                                                        );
                                                    }}
                                                />
                                                {SCENARIO_LABELS[s]}
                                            </label>
                                        ))}
                                    </div>
                                </div>
                                <div className="grid grid-cols-2 gap-2">
                                    <div className="space-y-1">
                                        <Label className="text-xs">RAM máx (MB, ≤512)</Label>
                                        <Input type="number" min={8} max={512} value={customMemMB} onChange={(e) => setCustomMemMB(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <Label className="text-xs">Archivo disco (MB, ≤128)</Label>
                                        <Input type="number" min={1} max={128} value={customDiskMB} onChange={(e) => setCustomDiskMB(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <Label className="text-xs">Entradas ZIP (≤250)</Label>
                                        <Input type="number" min={0} max={250} value={customZipEntries} onChange={(e) => setCustomZipEntries(e.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <Label className="text-xs">Archivo R2 (MB, ≤50)</Label>
                                        <Input type="number" min={0} max={50} value={customR2MB} onChange={(e) => setCustomR2MB(e.target.value)} />
                                    </div>
                                </div>
                                {mode === 'fleet' && (
                                    <div className="space-y-1">
                                        <Label className="text-xs">Cantidad de jobs (≤100)</Label>
                                        <Input type="number" min={1} max={100} value={customJobCount} onChange={(e) => setCustomJobCount(e.target.value)} />
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    <DialogFooter>
                        <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
                        <Button onClick={() => void handleLaunch()} disabled={submitting}>
                            {submitting && <LucideLoader className="h-4 w-4 mr-2 animate-spin" />}
                            Ejecutar prueba
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Report Dialog */}
            <Dialog open={!!selectedRun} onOpenChange={(o) => !o && setSelectedRun(null)}>
                <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Reporte de Stress Test — {selectedRun?.preset}</DialogTitle>
                        <DialogDescription className="font-mono text-xs">
                            ID: {selectedRun?.id} · Estado: {selectedRun?.status} · Veredicto: {selectedRun?.verdict ?? '-'}
                        </DialogDescription>
                    </DialogHeader>

                    {selectedRun && (
                        <div className="space-y-4 text-xs">
                            {selectedRun.error && (
                                <div className="rounded border border-destructive/40 bg-destructive/10 p-3 text-destructive">
                                    {selectedRun.error}
                                </div>
                            )}

                            {selectedRun.recommendations && selectedRun.recommendations.length > 0 && (
                                <div className="rounded border bg-muted/30 p-3 space-y-1">
                                    <div className="font-semibold">Recomendaciones</div>
                                    <ul className="list-disc pl-4 space-y-0.5 text-muted-foreground">
                                        {selectedRun.recommendations.map((rec, i) => <li key={i}>{rec}</li>)}
                                    </ul>
                                </div>
                            )}

                            {selectedRun.results && (
                                <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                                    <div className="border rounded p-2">
                                        <div className="text-muted-foreground">Pico RSS</div>
                                        <div className="font-mono font-semibold">{formatBytes(selectedRun.results.peakRssBytes)}</div>
                                    </div>
                                    <div className="border rounded p-2">
                                        <div className="text-muted-foreground">Pico Heap</div>
                                        <div className="font-mono font-semibold">{formatBytes(selectedRun.results.peakHeapUsedBytes)}</div>
                                    </div>
                                    <div className="border rounded p-2">
                                        <div className="text-muted-foreground">RAM libre mín.</div>
                                        <div className="font-mono font-semibold">{formatBytes(selectedRun.results.minSysFreeBytes)}</div>
                                    </div>
                                    <div className="border rounded p-2">
                                        <div className="text-muted-foreground">Disco libre mín.</div>
                                        <div className="font-mono font-semibold">{formatBytes(selectedRun.results.minDiskFreeBytes)}</div>
                                    </div>
                                </div>
                            )}

                            {selectedRun.results?.fleet && (
                                <div className="border rounded p-3 space-y-2">
                                    <div className="font-semibold">Resumen de flota (BullMQ)</div>
                                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2 font-mono">
                                        <div>OK: <strong>{selectedRun.results.fleet.completedJobs}/{selectedRun.results.fleet.totalJobs}</strong></div>
                                        <div>Fallos: <strong>{selectedRun.results.fleet.failedJobs}</strong></div>
                                        <div>p50 / p95: <strong>{selectedRun.results.fleet.p50LatencyMs ?? 0} / {selectedRun.results.fleet.p95LatencyMs ?? 0} ms</strong></div>
                                        <div>Throughput: <strong>{selectedRun.results.fleet.throughputJobsPerMin ?? 0} j/min</strong></div>
                                    </div>
                                </div>
                            )}

                            {selectedRun.results?.scenarios && Object.keys(selectedRun.results.scenarios).length > 0 && (
                                <div className="space-y-2">
                                    <div className="font-semibold">Métricas por escenario</div>
                                    {Object.entries(selectedRun.results.scenarios).map(([name, data]) => (
                                        <div key={name} className="border rounded p-2.5 space-y-1">
                                            <div className="font-mono font-semibold">
                                                {SCENARIO_LABELS[name as StressScenarioName] ?? name}
                                            </div>
                                            <pre className="text-[11px] bg-muted/40 p-2 rounded overflow-x-auto">
                                                {JSON.stringify(data, null, 2)}
                                            </pre>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
};
