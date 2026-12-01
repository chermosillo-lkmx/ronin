export type GateAction = "cancel" | "pass";

export interface ConfirmGate {
  session: string;
  stage: string;
  mergeGate: boolean;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ""}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

export function laneLabel(lane: "heavy" | "light"): string {
  return lane === "heavy" ? "pesado" : "ligero";
}

export function slotSummary(slot: { max: number; used: number; free: number }): string {
  return `${slot.used} usados · ${slot.free} libre${slot.free === 1 ? "" : "s"} de ${slot.max}`;
}

export function confirmText(action: GateAction, gate: ConfirmGate): string {
  if (action === "cancel") {
    return `El gate ${gate.stage} de ${gate.session} quedará como cancelado por el usuario. No gastará intento y la corrida o la cola se detendrá.`;
  }
  if (gate.mergeGate) {
    return `Pasar manualmente el gate ${gate.stage} de ${gate.session} guarda los SHAs del HEAD actual como aprobados y quedará marcado como override manual.`;
  }
  return `El gate ${gate.stage} de ${gate.session} quedará aprobado y marcado como override manual.`;
}
