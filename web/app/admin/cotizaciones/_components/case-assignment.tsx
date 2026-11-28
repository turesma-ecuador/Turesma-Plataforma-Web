"use client";

import { useState } from "react";
import { Loader2, UserRound, UserRoundCheck } from "lucide-react";

export type AdminResponsable = { id: number; nombre: string };
export type AssignmentHistoryEntry = {
  actor_nombre?: string | null;
  admin_anterior_nombre?: string | null;
  admin_nuevo_nombre?: string | null;
  creado_en: string;
};

type Props = {
  tipo: CaseType;
  casoId: number;
  responsableId?: number | null;
  responsableNombre?: string | null;
  historial?: AssignmentHistoryEntry[];
  administradores: AdminResponsable[];
  usuarioActualId?: number | null;
  puedeAsignarse: boolean;
  ocupado: boolean;
  onTomar: (tipo: CaseType, id: number) => void;
  onReasignar: (tipo: CaseType, id: number, administradorId: number) => Promise<void>;
};

type CaseType = "cotizacion" | "requerimiento";

export function CaseAssignment({
  tipo,
  casoId,
  responsableId,
  responsableNombre,
  historial = [],
  administradores,
  usuarioActualId,
  puedeAsignarse,
  ocupado,
  onTomar,
  onReasignar,
}: Props) {
  const [targetId, setTargetId] = useState("");
  const isMine = Number(responsableId) === Number(usuarioActualId);
  const availableTargets = administradores.filter(admin => admin.id !== Number(responsableId));

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-2 text-xs font-bold text-slate-700">
          {responsableId ? <UserRoundCheck size={15} className="text-emerald-600" /> : <UserRound size={15} className="text-amber-600" />}
          {responsableId
            ? <>Responsable: <span className="font-black">{responsableNombre || "Cuenta no disponible"}</span>{isMine ? " (tú)" : ""}</>
            : "Sin asignar · disponible para tomar"}
        </p>
        {!responsableId ? (
          puedeAsignarse ? (
          <button
            type="button"
            onClick={() => onTomar(tipo, casoId)}
            disabled={ocupado || !usuarioActualId}
            className="rounded-lg bg-[#E31E24] px-3 py-2 text-[10px] font-black uppercase tracking-widest text-white disabled:opacity-60"
          >
            {ocupado ? <Loader2 size={14} className="animate-spin" /> : "Tomar caso"}
          </button>
          ) : <span className="text-[10px] font-bold text-slate-400">Caso cerrado</span>
        ) : (
          <label className="flex items-center gap-2 text-[10px] font-bold text-slate-500">
            <span className="sr-only">Reasignar responsable del caso #{casoId}</span>
            <select
              value={targetId}
              disabled={ocupado || !puedeAsignarse || availableTargets.length === 0}
              onChange={event => {
                const nextId = event.target.value;
                setTargetId("");
                if (nextId) void onReasignar(tipo, casoId, Number(nextId));
              }}
              className="max-w-48 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-[10px] font-bold text-slate-700 disabled:opacity-60"
            >
              <option value="">Reasignar a...</option>
              {availableTargets.map(admin => (
                <option key={admin.id} value={admin.id}>{admin.nombre}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {historial.length > 0 && (
        <details className="mt-2 border-t border-slate-200 pt-2">
          <summary className="cursor-pointer text-[10px] font-bold text-slate-500">Historial de responsables ({historial.length})</summary>
          <ol className="mt-2 space-y-1.5">
            {historial.map((entry, index) => (
              <li key={`${entry.creado_en}-${index}`} className="text-[10px] text-slate-600">
                {entry.admin_anterior_nombre
                  ? `${entry.admin_anterior_nombre} → ${entry.admin_nuevo_nombre || "responsable eliminado"}`
                  : `Asignado a ${entry.admin_nuevo_nombre || "responsable eliminado"}`}
                {entry.actor_nombre ? ` · por ${entry.actor_nombre}` : ""}
                {entry.creado_en ? ` · ${new Date(entry.creado_en).toLocaleString("es-EC")}` : ""}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
