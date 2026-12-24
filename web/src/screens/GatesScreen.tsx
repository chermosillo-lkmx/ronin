import { useEffect, useRef, useState } from "react";
import { cancelGate, getGates, passGate, rejectSkip } from "../api";
import { confirmText, formatElapsed, laneLabel, slotSummary, type ConfirmGate, type GateAction } from "../components/gates/model";
import { useDialogFocus } from "../components/dialog-focus";
import type { GateSkipView, GatesSnapshot } from "../types";

interface GateConfirmation {
  action: GateAction;
  gate: ConfirmGate;
}

export function GatesScreen({ initial }: { initial?: GatesSnapshot }) {
  const [snapshot, setSnapshot] = useState<GatesSnapshot | null>(initial ?? null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<GateConfirmation | null>(null);
  const [acting, setActing] = useState(false);
  const [skipTarget, setSkipTarget] = useState<GateSkipView | null>(null);
  const [skipReason, setSkipReason] = useState("");
  const [skipError, setSkipError] = useState<string | null>(null);

  const load = async () => {
    try {
      setSnapshot(await getGates());
      setError(null);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    if (initial) return;
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      await load();
      if (alive) timer = window.setTimeout(poll, 3_000);
    };
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [initial]);

  const confirm = async () => {
    if (!confirmation) return;
    setActing(true);
    setError(null);
    try {
      const action = confirmation.action === "cancel" ? cancelGate : passGate;
      await action(confirmation.gate.session, confirmation.gate.stage);
      setConfirmation(null);
      await load();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setActing(false);
    }
  };

  const openSkip = (skip: GateSkipView) => {
    setSkipReason("");
    setSkipError(null);
    setSkipTarget(skip);
  };

  const confirmSkip = async () => {
    const reason = skipReason.trim();
    if (!skipTarget || !reason) return;
    setActing(true);
    setSkipError(null);
    try {
      await rejectSkip(skipTarget.session, reason);
      setSkipTarget(null);
      setSkipReason("");
      await load();
    } catch (failure) {
      // Dentro del diálogo: detrás del fondo modal nadie lo vería.
      setSkipError((failure as Error).message);
    } finally {
      setActing(false);
    }
  };

  const skips = snapshot?.skips ?? [];

  return <div className="nocturne ron-tests ron-gates">
    <header className="ron-tests-head">
      <div>
        <h2 className="ron-pf-title">Gates</h2>
        <p className="ron-pf-sub">Corridas, cola y cupos vivos del driver de verificación</p>
      </div>
      <span className="ron-pf-spacer" />
      <button className="n-btn n-btn-ghost" onClick={() => void load()}>Refrescar</button>
    </header>

    {error && <p className="ron-msg err" role="alert">{error}</p>}

    {snapshot && <>
      <section className="ron-gates-slots" aria-label="Cupos de gates">
        <Slot lane="heavy" summary={slotSummary(snapshot.slots.heavy)} used={snapshot.slots.heavy.used} max={snapshot.slots.heavy.max} />
        <Slot lane="light" summary={slotSummary(snapshot.slots.light)} used={snapshot.slots.light.used} max={snapshot.slots.light.max} />
      </section>

      <section className="ron-gates-section">
        <div className="ron-tests-section-head"><strong>{`Corriendo · ${snapshot.running.length}`}</strong></div>
        <div className="ron-gates-table-wrap">
          <table className="table ron-gates-table">
            <thead><tr><th>Sesión</th><th>Etapa</th><th>Carril</th><th>Comando</th><th>Desde</th><th>Lleva</th><th>Intento</th><th>Acciones</th></tr></thead>
            <tbody>
              {snapshot.running.length === 0 && <tr><td colSpan={8} className="ron-empty-cell">No hay gates corriendo.</td></tr>}
              {snapshot.running.map((gate) => <tr key={`${gate.session}:${gate.stage}`}>
                <td><code>{gate.session}</code></td>
                <td>{gate.stage}</td>
                <td><span className={`ron-gates-lane ${gate.lane}`}>{laneLabel(gate.lane)}</span></td>
                <td><code className="ron-gates-command" title={gate.cmd}>{gate.cmd}</code></td>
                <td>{new Date(gate.startedAt).toLocaleTimeString()}</td>
                <td className="ron-gates-elapsed">{formatElapsed(now - gate.startedAt)}</td>
                <td>{`${gate.attempt}/${gate.maxRetries}`}</td>
                <td><div className="ron-gates-actions">
                  <button className="n-btn n-btn-danger" onClick={() => setConfirmation({ action: "cancel", gate })}>Cancelar</button>
                  <button className="n-btn n-btn-secondary" onClick={() => setConfirmation({ action: "pass", gate })}>Pasar</button>
                </div></td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>

      <section className="ron-gates-section">
        <div className="ron-tests-section-head"><strong>{`Cola · ${snapshot.queue.length}`}</strong></div>
        <div className="ron-gates-table-wrap">
          <table className="table ron-gates-table">
            <thead><tr><th>Posición</th><th>Sesión</th><th>Etapa</th><th>Carril</th><th>Espera desde</th><th>Acciones</th></tr></thead>
            <tbody>
              {snapshot.queue.length === 0 && <tr><td colSpan={6} className="ron-empty-cell">La cola está vacía.</td></tr>}
              {snapshot.queue.map((gate, index) => <tr key={`${gate.session}:${gate.stage}`}>
                <td className="ron-gates-position">{index + 1}</td>
                <td><code>{gate.session}</code></td>
                <td>{gate.stage}</td>
                <td><span className={`ron-gates-lane ${gate.lane}`}>{laneLabel(gate.lane)}</span></td>
                <td>{`${new Date(gate.queuedAt).toLocaleTimeString()} · ${formatElapsed(now - gate.queuedAt)}`}</td>
                <td><div className="ron-gates-actions">
                  <button className="n-btn n-btn-danger" onClick={() => setConfirmation({ action: "cancel", gate })}>Cancelar</button>
                  <button className="n-btn n-btn-secondary" onClick={() => setConfirmation({ action: "pass", gate })}>Pasar</button>
                </div></td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>

      <section className="ron-gates-section ron-gates-skips">
        <div className="ron-tests-section-head"><strong>{`Skips de contrato · ${skips.length}`}</strong></div>
        <div className="ron-gates-table-wrap">
          <table className="table ron-gates-table">
            <thead><tr><th>Sesión</th><th>Motivo del skip</th><th>Declarado</th><th>Estado</th><th>Acciones</th></tr></thead>
            <tbody>
              {skips.length === 0 && <tr><td colSpan={5} className="ron-empty-cell">Ninguna sesión declaró un skip de contrato.</td></tr>}
              {skips.map((skip) => <tr key={skip.session}>
                <td><code>{skip.session}</code></td>
                <td className="ron-gates-skip-reason">{skip.reason}</td>
                <td>{skip.at ? new Date(skip.at).toLocaleTimeString() : "—"}</td>
                <td>{skip.rejected
                  ? <span className="ron-gates-skip-state rejected">{`Rechazado por ${skip.rejected.by}: ${skip.rejected.reason}`}</span>
                  : <span className="ron-gates-skip-state">Sin rechazo</span>}</td>
                <td><div className="ron-gates-actions">
                  <button
                    className="n-btn n-btn-danger"
                    disabled={!skip.rejectable}
                    aria-describedby={skip.blockedReason ? `ron-gates-skip-blocked-${skip.session}` : undefined}
                    onClick={() => openSkip(skip)}
                  >Rechazar skip</button>
                  {skip.blockedReason && <span id={`ron-gates-skip-blocked-${skip.session}`} className="ron-gates-skip-blocked">{skip.blockedReason}</span>}
                </div></td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </section>
    </>}

    {!snapshot && !error && <p className="ron-note">Cargando gates…</p>}
    {confirmation && <GateDialog confirmation={confirmation} busy={acting} onCancel={() => setConfirmation(null)} onConfirm={() => void confirm()} />}
    {skipTarget && <SkipRejectDialog
      skip={skipTarget}
      reason={skipReason}
      busy={acting}
      error={skipError}
      onReason={setSkipReason}
      onCancel={() => setSkipTarget(null)}
      onConfirm={() => void confirmSkip()}
    />}
  </div>;
}

function Slot({ lane, summary, used, max }: { lane: "heavy" | "light"; summary: string; used: number; max: number }) {
  const width = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return <div className={`ron-gates-slot ${lane}`}>
    <span>{lane === "heavy" ? "Cupo pesado" : "Cupo ligero"}</span>
    <strong>{summary}</strong>
    <i aria-hidden="true"><b style={{ width: `${width}%` }} /></i>
  </div>;
}

function GateDialog({ confirmation, busy, onCancel, onConfirm }: { confirmation: GateConfirmation; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const action = confirmation.action === "cancel" ? "Cancelar" : "Pasar";
  const focus = useDialogFocus<HTMLElement>(() => { if (!busy) onCancel(); });
  return <div className="ron-cfg-backdrop" role="presentation">
    <section ref={focus.ref} onKeyDown={focus.onKeyDown} className="ron-cfg-dialog ron-gates-dialog" role="dialog" aria-modal="true" aria-labelledby="ron-gates-dialog-title">
      <header><div><h2 id="ron-gates-dialog-title">{`${action} gate`}</h2><p>{confirmText(confirmation.action, confirmation.gate)}</p></div></header>
      <footer>
        <button className="n-btn n-btn-secondary" onClick={onCancel} disabled={busy} autoFocus>Volver</button>
        <button className={confirmation.action === "cancel" ? "n-btn n-btn-danger" : "n-btn n-btn-primary"} onClick={onConfirm} disabled={busy}>{busy ? "Aplicando…" : action}</button>
      </footer>
    </section>
  </div>;
}

/** Confirmación de «Rechazar skip»: el motivo es obligatorio y le llega tal cual al worker. */
export function SkipRejectDialog({ skip, reason, busy, error, onReason, onCancel, onConfirm }: {
  skip: GateSkipView;
  reason: string;
  busy: boolean;
  /** Fallo del último intento; se anuncia dentro del diálogo y el foco vuelve al motivo. */
  error?: string | null;
  onReason: (reason: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ready = reason.trim().length > 0;
  const focus = useDialogFocus<HTMLElement>(() => { if (!busy) onCancel(); });
  const field = useRef<HTMLTextAreaElement>(null);
  // El botón se deshabilita mientras se aplica y suelta el foco: con error, vuelve al motivo.
  useEffect(() => { if (error && !busy) field.current?.focus(); }, [error, busy]);
  return <div className="ron-cfg-backdrop" role="presentation">
    <section ref={focus.ref} onKeyDown={focus.onKeyDown} className="ron-cfg-dialog ron-gates-dialog" role="dialog" aria-modal="true" aria-labelledby="ron-gates-skip-title">
      <header><div>
        <h2 id="ron-gates-skip-title">Rechazar skip</h2>
        <p>{`${skip.session} declaró: «${skip.reason}». Se reabre sólo «Definir API» y el worker recibe el motivo.`}</p>
      </div></header>
      <form className="ron-gates-skip-form" onSubmit={(event) => { event.preventDefault(); if (ready && !busy) onConfirm(); }}>
        <label htmlFor="ron-gates-skip-reason">Motivo (obligatorio)</label>
        <textarea
          ref={field}
          id="ron-gates-skip-reason"
          className="input"
          aria-describedby={error ? "ron-gates-skip-error" : undefined}
          aria-invalid={error ? true : undefined}
          required
          maxLength={500}
          value={reason}
          onChange={(event) => onReason(event.target.value.replace(/\s+/g, " "))}
          placeholder="Qué rutas, bodies o respuestas sí cambian"
          autoFocus
        />
        {error && <p id="ron-gates-skip-error" className="ron-msg err" role="alert">{error}</p>}
        <footer>
          <button type="button" className="n-btn n-btn-secondary" onClick={onCancel} disabled={busy}>Volver</button>
          <button type="submit" className="n-btn n-btn-danger" disabled={busy || !ready}>{busy ? "Aplicando…" : "Rechazar skip"}</button>
        </footer>
      </form>
    </section>
  </div>;
}
