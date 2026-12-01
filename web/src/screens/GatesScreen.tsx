import { useEffect, useState } from "react";
import { cancelGate, getGates, passGate } from "../api";
import { confirmText, formatElapsed, laneLabel, slotSummary, type ConfirmGate, type GateAction } from "../components/gates/model";
import type { GatesSnapshot } from "../types";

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
    </>}

    {!snapshot && !error && <p className="ron-note">Cargando gates…</p>}
    {confirmation && <GateDialog confirmation={confirmation} busy={acting} onCancel={() => setConfirmation(null)} onConfirm={() => void confirm()} />}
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
  return <div className="ron-cfg-backdrop" role="presentation">
    <section className="ron-cfg-dialog ron-gates-dialog" role="dialog" aria-modal="true" aria-labelledby="ron-gates-dialog-title">
      <header><div><h2 id="ron-gates-dialog-title">{`${action} gate`}</h2><p>{confirmText(confirmation.action, confirmation.gate)}</p></div></header>
      <footer>
        <button className="n-btn n-btn-secondary" onClick={onCancel} disabled={busy} autoFocus>Volver</button>
        <button className={confirmation.action === "cancel" ? "n-btn n-btn-danger" : "n-btn n-btn-primary"} onClick={onConfirm} disabled={busy}>{busy ? "Aplicando…" : action}</button>
      </footer>
    </section>
  </div>;
}
