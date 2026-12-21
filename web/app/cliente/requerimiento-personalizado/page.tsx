"use client";


import { API_BASE_URL } from "@/lib/api-url";
import { FormEvent, Fragment, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, BusFront, CalendarDays, CheckCircle2, CreditCard, Download, FileText, Loader2, MapPin, Plus, Send, SlidersHorizontal, Trash2 } from "lucide-react";
import { getAuthHeaders, handleUnauthorized } from "../../../lib/session";
import { useClienteGuard } from "../../../lib/use-cliente-guard";
import { WhatsAppButton } from "../../../components/whatsapp-button";

const API = API_BASE_URL;
const INPUT = "w-full rounded-2xl border-2 border-slate-100 bg-slate-50 px-4 py-3 text-sm font-semibold text-slate-700 outline-none transition-all focus:border-[#E31E24] focus:bg-white placeholder:text-slate-300";

type Group = {
  cantidad_vehiculos: string; tipo_vehiculo: string; pasajeros_por_vehiculo: string; pasajeros_totales: string;
  fecha_servicio: string; fecha_fin: string; hora_salida: string; origen: string;
  destino: string; paradas: string; detalles: string; simultaneo: boolean;
  itinerario: Array<{ destino: string; fecha_llegada: string; dias_estadia: number; hora_salida: string }>;
};
type VehicleCategory = { value: string; label: string; minCapacity: number; maxCapacity: number };
type Request = {
  id: number; organizacion?: string | null; cantidad_vehiculos: number; estado: string;
  responsable_admin_id?: number | null; responsable_admin_nombre?: string | null; responsable_admin_whatsapp?: string | null;
  precio_final?: number | null; reserva_id?: number | null; respuesta_admin?: string | null;
  estado_despacho?: string | null; reserva_estado_pago?: string | null;
  service_groups?: Array<{
    cantidad_vehiculos: number; tipo_vehiculo?: string | null; pasajeros_por_vehiculo?: number | null; pasajeros_totales?: number | null;
    fecha_servicio?: string | null; fecha_fin?: string | null; hora_salida?: string | null;
    origen?: string | null; destino?: string | null; precio_total?: number | null;
    itinerario?: Array<{ destino: string; fecha_llegada?: string | null; dias_estadia: number; hora_salida?: string | null }>;
    incluido_en_propuesta?: boolean; motivo_no_inclusion?: string | null;
  }>;
  unidades_despacho?: Array<{
    grupo_numero: number; unidad_numero: number; estado: string;
    fecha_programada: string; fecha_fin_programada?: string | null; vehiculo_placa?: string | null;
  }>;
  creado_en: string;
};
const emptyGroup = (): Group => ({
  cantidad_vehiculos: "1", tipo_vehiculo: "", pasajeros_por_vehiculo: "", pasajeros_totales: "",
  fecha_servicio: "", fecha_fin: "", hora_salida: "", origen: "", destino: "",
  paradas: "", detalles: "", simultaneo: false, itinerario: [],
});

const addDaysToDate = (date: string, days: number) => {
  const [year, month, day] = date.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1, day));
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
};

const formatDate = (date: string) => {
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year}`;
};

const getServiceGroupDateError = (group: Group) => {
  const now = getEcuadorDateTime();
  if (group.fecha_servicio && group.fecha_servicio < now.date) {
    return "La fecha de inicio no puede ser anterior a la fecha actual.";
  }
  if (group.fecha_servicio === now.date && group.hora_salida && group.hora_salida < now.time) {
    return "La hora de salida no puede ser anterior a la hora actual.";
  }
  if (group.fecha_servicio && group.fecha_fin && group.fecha_fin < group.fecha_servicio) {
    return "La fecha final del servicio no puede ser anterior a la fecha de inicio.";
  }

  for (const stop of group.itinerario) {
    if (stop.dias_estadia > 0 && !stop.fecha_llegada) {
      return `Indica la fecha de llegada a ${stop.destino || "cada destino"} para calcular la estadía.`;
    }
    if (stop.dias_estadia > 0 && !group.fecha_servicio) {
      return "Completa la fecha de inicio del servicio para indicar una estadía.";
    }
    if (stop.fecha_llegada && group.fecha_servicio && stop.fecha_llegada < group.fecha_servicio) {
      return `La llegada a ${stop.destino || "este destino"} debe ser igual o posterior al inicio del servicio.`;
    }
    if (stop.fecha_llegada && group.fecha_fin && stop.fecha_llegada > group.fecha_fin) {
      return `La llegada a ${stop.destino || "este destino"} no puede ser posterior a la fecha final del servicio.`;
    }
    if (stop.dias_estadia > 0 && (!group.fecha_servicio || !group.fecha_fin)) {
      if (stop.fecha_llegada) {
        return `La fecha final del servicio debe ser ${formatDate(addDaysToDate(stop.fecha_llegada, stop.dias_estadia))} o posterior para cubrir la estadía en ${stop.destino || "este destino"}.`;
      }
      return "Completa las fechas de inicio y final del servicio para indicar una estadía.";
    }
    if (stop.fecha_llegada && group.fecha_fin
      && addDaysToDate(stop.fecha_llegada, stop.dias_estadia) > group.fecha_fin) {
      return `La fecha final del servicio debe ser ${formatDate(addDaysToDate(stop.fecha_llegada, stop.dias_estadia))} o posterior para cubrir la estadía en ${stop.destino || "este destino"}.`;
    }
  }

  if (group.fecha_servicio && group.fecha_fin) {
    const totalStayDays = group.itinerario.reduce((total, stop) => total + stop.dias_estadia, 0);
    const availableDays = (Date.parse(`${group.fecha_fin}T00:00:00.000Z`)
      - Date.parse(`${group.fecha_servicio}T00:00:00.000Z`)) / 86400000;
    if (totalStayDays > availableDays) {
      return `Las estadías suman ${totalStayDays} días, pero el rango del servicio solo permite ${availableDays}. Amplía la fecha final.`;
    }
  }

  return "";
};

const getMinimumServiceEndDate = (group: Group) => {
  const dates = [
    group.fecha_servicio,
    ...group.itinerario
      .filter(stop => stop.fecha_llegada)
      .map(stop => addDaysToDate(stop.fecha_llegada, stop.dias_estadia)),
  ].filter((date): date is string => Boolean(date));
  dates.sort();
  return dates[dates.length - 1] || "";
};

const getEcuadorDateTime = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || "";
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    time: `${value("hour")}:${value("minute")}`,
  };
};

export default function ClienteRequerimientoPersonalizadoPage() {
  const { user, checkingSession } = useClienteGuard();
  const [organizacion, setOrganizacion] = useState("");
  const [detalles, setDetalles] = useState("");
  const [groups, setGroups] = useState<Group[]>([emptyGroup()]);
  const [requests, setRequests] = useState<Request[]>([]);
  const [vehicleCategories, setVehicleCategories] = useState<VehicleCategory[]>([]);
  const [vehicleCategoriesLoading, setVehicleCategoriesLoading] = useState(true);
  const [vehicleCategoriesError, setVehicleCategoriesError] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [payingId, setPayingId] = useState<number | null>(null);

  const load = async () => {
    if (!user?.id) return;
    try {
      const response = await fetch(`${API}/api/requerimientos-personalizados/mios`, { headers: getAuthHeaders() });
      if (handleUnauthorized(response.status)) return;
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudieron cargar tus requerimientos");
      setRequests(Array.isArray(data) ? data : []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudieron cargar tus requerimientos");
    } finally { setLoading(false); }
  };
  useEffect(() => { if (!checkingSession) void load(); }, [checkingSession, user?.id]);

  useEffect(() => {
    let active = true;
    const loadVehicleTypes = async () => {
      try {
        const response = await fetch(`${API}/api/usuarios/vehiculos`);
        if (!response.ok) throw new Error("No se pudieron cargar las categorías de vehículos");
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw new Error("La respuesta de categorías de vehículos no es válida");
        const categories = new Map<string, VehicleCategory>();
        data.forEach((vehicle: unknown) => {
          if (typeof vehicle !== "object" || vehicle === null || !("tipo" in vehicle) || !("capacidad" in vehicle)) return;
          const label = String(vehicle.tipo || "").trim();
          const capacity = Number(vehicle.capacidad);
          if (!label || !Number.isInteger(capacity) || capacity < 1) return;
          const value = label.toLowerCase();
          const existing = categories.get(value);
          categories.set(value, {
            value,
            label,
            minCapacity: existing ? Math.min(existing.minCapacity, capacity) : capacity,
            maxCapacity: existing ? Math.max(existing.maxCapacity, capacity) : capacity,
          });
        });
        if (active) {
          setVehicleCategories(Array.from(categories.values()).sort((a, b) => a.label.localeCompare(b.label, "es")));
        }
      } catch (reason) {
        if (active) setVehicleCategoriesError(reason instanceof Error ? reason.message : "No se pudieron cargar las categorías de vehículos");
      } finally {
        if (active) setVehicleCategoriesLoading(false);
      }
    };
    void loadVehicleTypes();
    return () => { active = false; };
  }, []);

  const updateGroup = (index: number, patch: Partial<Group>) =>
    setGroups(current => current.map((group, i) => i === index ? { ...group, ...patch } : group));

  const acceptProposal = async (request: Request) => {
    setPayingId(request.id); setError("");
    try {
      const response = await fetch(`${API}/api/requerimientos-personalizados/${request.id}/aceptar`, {
        method: "POST", headers: getAuthHeaders(),
      });
      if (handleUnauthorized(response.status)) return;
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudo aceptar la propuesta");
      window.location.assign(`/cliente/historial?abrir_pago=${data.reserva_id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo aceptar la propuesta");
    } finally { setPayingId(null); }
  };

  const downloadProforma = async (request: Request) => {
    setPayingId(request.id); setError("");
    try {
      const response = await fetch(`${API}/api/requerimientos-personalizados/${request.id}/proforma`, {
        headers: getAuthHeaders(),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || "No se pudo descargar la proforma");
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `proforma_requerimiento_${request.id}.pdf`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo descargar la proforma");
    } finally { setPayingId(null); }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(""); setMessage("");
    const invalidGroupIndex = groups.findIndex(group => getServiceGroupDateError(group));
    if (invalidGroupIndex >= 0) {
      document.getElementById(`service-group-${invalidGroupIndex}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setSending(true);
    try {
      const response = await fetch(`${API}/api/requerimientos-personalizados`, {
        method: "POST", headers: getAuthHeaders(),
        body: JSON.stringify({
          organizacion, detalles,
          grupos_servicio: groups.map(group => {
            const vehicleCount = Number(group.cantidad_vehiculos);
            const totalPassengers = Number(group.pasajeros_totales);
            return {
              ...group,
              cantidad_vehiculos: vehicleCount,
              pasajeros_totales: totalPassengers > 0 ? totalPassengers : null,
              pasajeros_por_vehiculo: totalPassengers > 0 && vehicleCount > 0
                ? Math.ceil(totalPassengers / vehicleCount)
                : null,
            };
          }),
        }),
      });
      if (handleUnauthorized(response.status)) return;
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "No se pudo enviar el requerimiento");
      setMessage("Solicitud enviada. Administración revisará los detalles y te enviará una propuesta desde esta página.");
      setOrganizacion(""); setDetalles(""); setGroups([emptyGroup()]); await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "No se pudo enviar el requerimiento");
    } finally { setSending(false); }
  };

  if (checkingSession) return <div className="flex h-64 items-center justify-center"><Loader2 className="animate-spin text-[#E31E24]" size={34} /></div>;
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header data-tour-target="portal-custom-request" className="rounded-3xl bg-[#0b0f1a] p-6 text-white shadow-xl sm:p-8">
        <div className="flex items-start gap-4">
          <div className="rounded-2xl bg-[#E31E24] p-3"><FileText size={24} /></div>
          <div><h1 className="text-xl font-black sm:text-2xl">Requerimiento personalizado</h1>
            <p className="mt-2 text-sm text-slate-300">Solicita varios vehículos, rutas especiales o servicios para tu empresa. Administración lo recibirá en Cotizaciones para revisar disponibilidad y definir el precio.</p>
          </div>
        </div>
      </header>
      <form onSubmit={submit} className="space-y-5 rounded-3xl border border-slate-200 bg-white p-5 shadow-xl sm:p-7">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Secciones del requerimiento">
          {[
            { label: "Vehículos", Icon: BusFront },
            { label: "Fecha y horario", Icon: CalendarDays },
            { label: "Recorrido", Icon: MapPin },
            { label: "Opciones", Icon: SlidersHorizontal },
          ].map(({ label, Icon }) => (
            <div key={label} className="flex min-h-14 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-slate-700">
              <Icon size={16} className="shrink-0 text-[#E31E24]" />
              <span className="text-[10px] font-black uppercase leading-tight tracking-wide">{label}</span>
            </div>
          ))}
        </div>
        <p className="text-xs leading-relaxed text-slate-500">
          Completa lo necesario. Los campos marcados con <strong className="text-slate-800">*</strong> son obligatorios.
        </p>
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
          <label htmlFor="custom-organization" className="mb-1.5 block text-xs font-bold text-slate-700">Empresa u organización <span className="font-normal text-slate-400">(opcional)</span></label>
          <input id="custom-organization" value={organizacion} maxLength={200} onChange={e => setOrganizacion(e.target.value)} className={INPUT} placeholder="Nombre de la empresa" />
        </div>
        {vehicleCategoriesError && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-bold text-red-700">{vehicleCategoriesError}</p>}
        {groups.map((group, index) => {
          const hasStay = group.itinerario.some(stop => stop.dias_estadia > 0);
          const dateError = getServiceGroupDateError(group);
          const minimumEndDate = getMinimumServiceEndDate(group);
          const ecuadorNow = getEcuadorDateTime();
          const selectedCategory = vehicleCategories.find(category => category.value === group.tipo_vehiculo.trim().toLowerCase());
          const passengerCount = Number(group.pasajeros_totales);
          const vehicleCount = Number(group.cantidad_vehiculos);
          const totalCategoryCapacity = selectedCategory && Number.isInteger(vehicleCount) && vehicleCount > 0
            ? selectedCategory.maxCapacity * vehicleCount
            : 0;
          const exceedsCategoryCapacity = Boolean(totalCategoryCapacity && passengerCount > totalCategoryCapacity);
          return <section id={`service-group-${index}`} key={index} className="space-y-5 rounded-3xl border border-slate-200 bg-slate-50 p-4 sm:p-6">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-black text-slate-800">Grupo {index + 1}</h2>
              <p className="mt-1 text-xs text-slate-500">Define los vehículos, el horario y el recorrido de este servicio.</p>
            </div>
            {groups.length > 1 && <button type="button" onClick={() => setGroups(current => current.filter((_, i) => i !== index))} className="inline-flex shrink-0 items-center gap-1 text-[10px] font-black uppercase text-red-600"><Trash2 size={13} /> Quitar</button>}
          </div>
          <div className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-6">
            {([
              ["cantidad_vehiculos", "Cantidad de vehículos", "number", "1"],
              ["tipo_vehiculo", "Tipo de vehículo", "select", ""],
              ["pasajeros_totales", "Total de pasajeros", "number", "Ej. 25"],
              ["fecha_servicio", "Fecha de inicio", "date", ""],
              ["fecha_fin", "Fecha final", "date", ""],
              ["hora_salida", "Hora de salida", "time", ""],
              ["origen", "Origen", "text", "Ciudad o dirección"],
              ["destino", "Destino final", "text", "Destino final del grupo"],
            ] as const).map(([field, label, type, placeholder], fieldIndex) => {
              const sectionTitle = fieldIndex === 0
                ? "1. Vehículos y capacidad"
                : fieldIndex === 3
                  ? "2. Fecha y horario"
                  : fieldIndex === 6
                    ? "3. Recorrido"
                    : "";
              const isRequired = ["cantidad_vehiculos", "pasajeros_totales", "fecha_servicio", "origen", "destino"].includes(field)
                || field === "fecha_fin" && hasStay;
              const visibleLabel = field === "fecha_fin"
                ? hasStay ? "Fecha final del servicio (incluye estadías)" : "Fecha final del servicio (opcional)"
                : label;
              return <Fragment key={field}>
              {sectionTitle && <div className="col-span-full border-b border-slate-200 pb-2 pt-1 text-xs font-black uppercase tracking-wider text-slate-700">{sectionTitle}</div>}
              <div className={`min-w-0 space-y-1.5 ${fieldIndex >= 6 ? "sm:col-span-2 xl:col-span-3" : "sm:col-span-1 xl:col-span-2"}`}>
              <label htmlFor={`custom-${field}-${index}`} className="text-[11px] font-black uppercase tracking-wide text-slate-600">{visibleLabel}{isRequired ? " *" : ""}</label>
              {field === "tipo_vehiculo" ? (
                <select id={`custom-${field}-${index}`} value={group.tipo_vehiculo}
                  onChange={event => updateGroup(index, { tipo_vehiculo: event.target.value })} className={INPUT + " capitalize"}>
                  <option value="">
                    {vehicleCategoriesLoading ? "Cargando categorías..." : vehicleCategoriesError ? "No se pudieron cargar las categorías" : vehicleCategories.length ? "Selecciona un tipo (opcional)" : "No hay categorías registradas"}
                  </option>
                  {vehicleCategories.map(category => (
                    <option key={category.value} value={category.value}>
                      {category.minCapacity === category.maxCapacity
                        ? `${category.label} · ${category.maxCapacity} pasajeros/vehículo`
                        : `${category.label} · ${category.minCapacity}–${category.maxCapacity} pasajeros/vehículo`}
                    </option>
                  ))}
                </select>
              ) : (
                <input id={`custom-${field}-${index}`} type={type} value={group[field]} placeholder={placeholder}
                  min={field === "fecha_servicio"
                    ? ecuadorNow.date
                    : field === "fecha_fin"
                      ? minimumEndDate || group.fecha_servicio || ecuadorNow.date
                      : field === "hora_salida" && group.fecha_servicio === ecuadorNow.date
                        ? ecuadorNow.time
                        : undefined}
                  max={type === "number" ? 1000 : undefined}
                  aria-invalid={field === "pasajeros_totales" && exceedsCategoryCapacity}
                  aria-describedby={field === "pasajeros_totales" ? `custom-capacity-help-${index}` : undefined}
                  required={isRequired}
                  onChange={e => updateGroup(index, { [field]: e.target.value })} className={INPUT} />
              )}
              {field === "fecha_fin" && hasStay && <p className="text-[11px] leading-relaxed text-slate-500">Debe cubrir todos los días de estadía.</p>}
              {field === "pasajeros_totales" && (
                <div id={`custom-capacity-help-${index}`} className="space-y-1 text-[11px] leading-relaxed text-slate-500">
                  {selectedCategory
                    ? <p><strong className="text-slate-700">Capacidad por unidad:</strong> {selectedCategory.minCapacity === selectedCategory.maxCapacity
                      ? `${selectedCategory.maxCapacity} pasajeros`
                      : `${selectedCategory.minCapacity}–${selectedCategory.maxCapacity} pasajeros`}.
                      {vehicleCount > 0 && <> <strong className="text-slate-700">Capacidad total:</strong> hasta {totalCategoryCapacity} pasajeros.</>}
                    </p>
                    : <p>Indica cuántas personas viajarán en total. Administración puede recomendar el vehículo si aún no eliges un tipo.</p>}
                  {exceedsCategoryCapacity && <p role="alert" className="font-semibold text-red-700">
                    Necesitas capacidad para {passengerCount} pasajeros, pero estas unidades admiten hasta {totalCategoryCapacity}. Agrega vehículos o cambia el tipo.
                  </p>}
                  {Number.isInteger(passengerCount) && passengerCount > 0 && Number.isInteger(vehicleCount) && vehicleCount > 0
                    && <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 font-semibold text-slate-700">
                      El sistema distribuirá aproximadamente {Math.ceil(passengerCount / vehicleCount)} pasajeros por unidad.
                      Si quedan cupos libres, la última unidad tendrá menos pasajeros.
                    </p>}
                </div>
              )}
              </div></Fragment>})}
          </div>
          <div className="space-y-3 rounded-xl border border-blue-100 bg-blue-50/60 p-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-[11px] font-black uppercase tracking-wide text-blue-900">Destinos intermedios (opcional)</p>
                <p className="mt-1 text-xs leading-relaxed text-blue-800">Agrégalos en el orden del recorrido. Si hay estadía, indica la llegada y los días; la fecha final del servicio debe incluirlos.</p>
              </div>
              <button type="button" disabled={group.itinerario.length >= 10}
                onClick={() => updateGroup(index, {
                  itinerario: [...group.itinerario, { destino: "", fecha_llegada: "", dias_estadia: 0, hora_salida: "" }],
                })}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-[10px] font-black uppercase text-blue-800 shadow-sm transition hover:bg-blue-100 disabled:opacity-50">
                <Plus size={14} /> Agregar destino
              </button>
            </div>
            {group.itinerario.map((stop, stopIndex) => (
              <div key={stopIndex} className="grid items-end gap-3 rounded-lg border border-blue-100 bg-white p-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <label htmlFor={`custom-stop-${index}-${stopIndex}`} className="text-[11px] font-black uppercase tracking-wide text-slate-600">
                    Destino {stopIndex + 1}
                    <input id={`custom-stop-${index}-${stopIndex}`} maxLength={300} required value={stop.destino}
                      onChange={event => updateGroup(index, {
                        itinerario: group.itinerario.map((item, itemIndex) => itemIndex === stopIndex ? { ...item, destino: event.target.value } : item),
                      })}
                      className={`${INPUT} mt-1`} placeholder="Ciudad o lugar" />
                  </label>
                  <label htmlFor={`custom-arrival-${index}-${stopIndex}`} className="text-[11px] font-black uppercase tracking-wide text-slate-600">
                    {stop.dias_estadia > 0 ? "Llegada *" : "Llegada (opcional)"}
                    <input id={`custom-arrival-${index}-${stopIndex}`} type="date" min={group.fecha_servicio || undefined} max={group.fecha_fin || undefined}
                      required={stop.dias_estadia > 0}
                      value={stop.fecha_llegada}
                      onChange={event => updateGroup(index, {
                        itinerario: group.itinerario.map((item, itemIndex) => itemIndex === stopIndex ? { ...item, fecha_llegada: event.target.value } : item),
                      })}
                      className={`${INPUT} mt-1`} />
                  </label>
                  <label htmlFor={`custom-stay-${index}-${stopIndex}`} className="text-[11px] font-black uppercase tracking-wide text-slate-600">
                    Estadía (días; 0 si no aplica)
                    <input id={`custom-stay-${index}-${stopIndex}`} type="number" min={0} max={365} step={1} value={stop.dias_estadia}
                      onChange={event => updateGroup(index, {
                        itinerario: group.itinerario.map((item, itemIndex) => itemIndex === stopIndex ? { ...item, dias_estadia: Math.max(0, Math.min(365, Number(event.target.value) || 0)) } : item),
                      })}
                      className={`${INPUT} mt-1`} />
                  </label>
                  <label htmlFor={`custom-stop-departure-${index}-${stopIndex}`} className="text-[11px] font-black uppercase tracking-wide text-slate-600">
                    Hora de salida
                    <input id={`custom-stop-departure-${index}-${stopIndex}`} type="time" value={stop.hora_salida}
                      min={group.fecha_servicio === ecuadorNow.date ? ecuadorNow.time : undefined}
                      onChange={event => updateGroup(index, {
                        itinerario: group.itinerario.map((item, itemIndex) => itemIndex === stopIndex ? { ...item, hora_salida: event.target.value } : item),
                      })}
                      className={`${INPUT} mt-1`} />
                  </label>
                  <div className="flex items-end gap-1">
                    <button type="button" disabled={stopIndex === 0}
                      onClick={() => {
                        const itinerary = [...group.itinerario];
                        [itinerary[stopIndex - 1], itinerary[stopIndex]] = [itinerary[stopIndex], itinerary[stopIndex - 1]];
                        updateGroup(index, { itinerario: itinerary });
                      }}
                      aria-label={`Mover destino ${stopIndex + 1} arriba`}
                      className="rounded-lg p-2 text-slate-500 disabled:opacity-30"><ArrowUp size={14} /></button>
                    <button type="button" disabled={stopIndex === group.itinerario.length - 1}
                      onClick={() => {
                        const itinerary = [...group.itinerario];
                        [itinerary[stopIndex], itinerary[stopIndex + 1]] = [itinerary[stopIndex + 1], itinerary[stopIndex]];
                        updateGroup(index, { itinerario: itinerary });
                      }}
                      aria-label={`Mover destino ${stopIndex + 1} abajo`}
                      className="rounded-lg p-2 text-slate-500 disabled:opacity-30"><ArrowDown size={14} /></button>
                    <button type="button"
                      onClick={() => updateGroup(index, { itinerario: group.itinerario.filter((_, itemIndex) => itemIndex !== stopIndex) })}
                      aria-label={`Quitar destino ${stopIndex + 1}`}
                      className="rounded-lg p-2 text-red-600 hover:bg-red-50"><Trash2 size={14} /></button>
                  </div>
              </div>
            ))}
            {dateError && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs font-semibold leading-relaxed text-amber-900">{dateError}</p>}
          </div>
          <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
            <p className="border-b border-slate-100 pb-2 text-xs font-black uppercase tracking-wider text-slate-700">4. Opciones adicionales</p>
            <label className="flex items-start gap-3 rounded-xl bg-slate-50 p-3 text-xs font-semibold leading-relaxed text-slate-700">
              <input type="checkbox" checked={group.simultaneo} onChange={e => updateGroup(index, { simultaneo: e.target.checked })} className="mt-0.5 accent-[#E31E24]" />
              <span>Los vehículos deben operar simultáneamente <span className="block font-normal text-slate-500">Marca esta opción si todas las unidades deben salir o continuar juntas.</span></span>
            </label>
            <div className="space-y-1.5">
              <label htmlFor={`custom-details-${index}`} className="text-xs font-bold text-slate-700">Indicaciones adicionales <span className="font-normal text-slate-400">(opcional)</span></label>
              <input id={`custom-details-${index}`} value={group.detalles} maxLength={2000} onChange={e => updateGroup(index, { detalles: e.target.value })} className={INPUT} placeholder="Equipaje, horarios especiales o necesidades adicionales" />
            </div>
          </div>
        </section>;
        })}
        <button type="button" onClick={() => setGroups(current => [...current, emptyGroup()])} disabled={groups.length >= 20} className="inline-flex items-center gap-2 rounded-xl border border-[#E31E24]/30 px-4 py-2 text-[10px] font-black uppercase tracking-widest text-[#E31E24] disabled:opacity-50"><Plus size={14} /> Agregar grupo</button>
        <div><label htmlFor="custom-request-details" className="mb-1.5 block text-[11px] font-black uppercase tracking-wide text-slate-600">Cuéntanos qué necesitas *</label>
          <textarea id="custom-request-details" required minLength={10} maxLength={5000} rows={6} value={detalles} onChange={e => setDetalles(e.target.value)} className={INPUT + " resize-y"} placeholder="Describe el servicio completo para preparar tu propuesta." />
          <p className="mt-1 text-xs text-slate-500">Incluye el propósito del viaje y cualquier detalle importante. Escribe al menos 10 caracteres.</p>
        </div>
        {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm font-bold text-red-700">{error}</p>}
        {message && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-bold text-emerald-700">{message}</p>}
        <div className="sticky bottom-3 z-10 rounded-2xl border border-slate-200 bg-white/95 p-2 shadow-lg backdrop-blur">
          <button type="submit" disabled={sending} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E31E24] px-5 py-3.5 text-xs font-black uppercase tracking-widest text-white shadow-lg shadow-red-200 transition hover:bg-red-700 disabled:opacity-60">
            <Send size={16} /> {sending ? "Enviando..." : "Enviar a cotizaciones"}
          </button>
        </div>
      </form>
      <section className="space-y-3"><h2 className="text-xs font-black uppercase tracking-widest text-slate-700">Mis requerimientos</h2>
        {loading ? <Loader2 className="animate-spin text-[#E31E24]" size={24} /> : requests.map(request => {
          const hasProposal = ["propuesta_enviada", "pago_pendiente", "pagado"].includes(request.estado);
          const groups = request.service_groups || [];
          const excludedGroupCount = groups.filter(group => group.incluido_en_propuesta === false).length;
          return <article key={request.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap justify-between gap-2">
              <p className="font-black text-slate-800">Requerimiento #{request.id}{request.organizacion ? ` · ${request.organizacion}` : ""}</p>
              <span className="rounded-full bg-slate-100 px-3 py-1 text-[9px] font-black uppercase text-slate-600">{request.estado.replace(/_/g, " ")}</span>
            </div>
            {request.responsable_admin_nombre && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
              <p className="text-xs font-semibold text-emerald-900">Tu contacto de Turesma: <strong>{request.responsable_admin_nombre}</strong></p>
              {request.responsable_admin_whatsapp ? (
                <WhatsAppButton
                  telefono={request.responsable_admin_whatsapp}
                  variant="full"
                  label="Contactar responsable"
                  title={`WhatsApp de ${request.responsable_admin_nombre}`}
                  mensaje={`Hola ${request.responsable_admin_nombre}, necesito ayuda con mi requerimiento #${request.id}.`}
                />
              ) : (
                <p className="text-xs text-amber-800">El WhatsApp laboral de este responsable no está configurado.</p>
              )}
            </div>}
            {!hasProposal && groups.map((group, index) => <div key={index} className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
              <p className="font-black">Grupo {index + 1} · {group.cantidad_vehiculos} vehículo(s){group.tipo_vehiculo ? ` · ${group.tipo_vehiculo}` : ""}</p>
              <p className="mt-1">{group.origen || "Salida"} → {group.destino || "Destino"}{group.fecha_servicio ? ` · ${group.fecha_servicio.slice(0, 10)}` : ""}{group.hora_salida ? ` · ${group.hora_salida}` : ""}</p>
              {group.itinerario?.length ? <ol className="mt-2 list-inside list-decimal space-y-0.5 text-slate-600">
                {group.itinerario.map((stop, stopIndex) => <li key={stopIndex}>
                  {stop.destino}{stop.fecha_llegada ? ` · llegada ${stop.fecha_llegada.slice(0, 10)}` : ""}{stop.dias_estadia ? ` · estadía ${stop.dias_estadia} día(s)` : ""}
                </li>)}
              </ol> : null}
            </div>)}
            {hasProposal && <div className="mt-3 space-y-3 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-black text-emerald-700">Total de la propuesta{excludedGroupCount ? " parcial" : ""}: ${Number(request.precio_final || 0).toFixed(2)}</p>
                <button type="button" onClick={() => void downloadProforma(request)} disabled={payingId === request.id}
                  className="inline-flex items-center gap-2 rounded-xl border border-emerald-300 bg-white px-3 py-2 text-[10px] font-black uppercase tracking-widest text-emerald-800 disabled:opacity-60">
                  {payingId === request.id ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Proforma PDF
                </button>
              </div>
              {groups.map((group, index) => <div key={index} className="rounded-lg bg-white/80 p-3 text-xs text-slate-700">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-black">Grupo {index + 1} · {group.cantidad_vehiculos} vehículo(s){group.tipo_vehiculo ? ` · ${group.tipo_vehiculo}` : ""}</p>
                  <span className={`rounded-full px-2 py-1 text-[9px] font-black uppercase ${group.incluido_en_propuesta === false ? "bg-slate-100 text-slate-600" : "bg-emerald-100 text-emerald-700"}`}>
                    {group.incluido_en_propuesta === false ? "No incluido" : "Incluido"}
                  </span>
                </div>
                <p className="mt-1">{group.origen || "Salida"} → {group.destino || "Destino"}{group.fecha_servicio ? ` · ${group.fecha_servicio.slice(0, 10)}` : ""}{group.hora_salida ? ` · ${group.hora_salida}` : ""}</p>
                {group.itinerario?.length ? <div className="mt-2 rounded-lg border border-violet-100 bg-violet-50 p-2.5">
                  <p className="text-[9px] font-black uppercase tracking-widest text-violet-700">Destinos intermedios · en orden</p>
                  <ol className="mt-1 list-inside list-decimal space-y-0.5 text-xs text-violet-950">
                    {group.itinerario.map((stop, stopIndex) => <li key={stopIndex}>
                      {stop.destino}{stop.fecha_llegada ? ` · llegada ${stop.fecha_llegada.slice(0, 10)}` : ""}{stop.dias_estadia ? ` · estadía ${stop.dias_estadia} día(s)` : ""}{stop.hora_salida ? ` · salida ${stop.hora_salida}` : ""}
                    </li>)}
                  </ol>
                </div> : null}
                {group.incluido_en_propuesta === false
                  ? <p className="mt-1 font-semibold text-slate-500">{group.motivo_no_inclusion || "Este grupo no forma parte de la propuesta ni de la reserva."}</p>
                  : <p className="mt-1 font-bold text-emerald-700">Subtotal del grupo: ${Number(group.precio_total || 0).toFixed(2)}</p>}
                {group.incluido_en_propuesta !== false && !!request.unidades_despacho?.filter(unit => unit.grupo_numero === index + 1).length && <div className="mt-2 grid gap-1 sm:grid-cols-2">
                  {request.unidades_despacho.filter(unit => unit.grupo_numero === index + 1).map(unit => (
                    <p key={unit.unidad_numero} className="rounded-lg border border-slate-100 bg-white px-2.5 py-2 text-[10px] font-semibold text-slate-600">
                      Unidad {unit.unidad_numero}: <span className="font-black text-slate-800">{unit.estado.replace(/_/g, " ")}</span>
                      {unit.vehiculo_placa ? ` · ${unit.vehiculo_placa}` : ""}
                    </p>
                  ))}
                </div>}
              </div>)}
              {request.reserva_id && request.estado === "pago_pendiente" && <a href={`/cliente/historial?abrir_pago=${request.reserva_id}`}
                className="inline-flex items-center gap-2 rounded-xl bg-[#E31E24] px-3 py-2 text-[10px] font-black uppercase tracking-widest text-white hover:bg-red-700">
                <CreditCard size={14} /> Continuar al pago
              </a>}
              {!request.reserva_id && request.estado === "propuesta_enviada" && <button type="button" onClick={() => void acceptProposal(request)} disabled={payingId === request.id}
                className="inline-flex items-center gap-2 rounded-xl bg-[#E31E24] px-3 py-2 text-[10px] font-black uppercase tracking-widest text-white hover:bg-red-700 disabled:opacity-60">
                {payingId === request.id ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} {excludedGroupCount ? "Aceptar propuesta parcial y continuar al pago" : "Aceptar y continuar al pago"}
              </button>}
              {request.estado === "pagado" && <p className="inline-flex items-center gap-2 text-xs font-black text-emerald-700"><CheckCircle2 size={15} /> Pago confirmado · Despacho: {request.estado_despacho || "pendiente"}</p>}
            </div>}
            {request.estado_despacho === "error" && <p className="mt-3 rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">El pago está confirmado. Estamos revisando la preparación del despacho y te avisaremos cuando esté listo.</p>}
            {request.respuesta_admin && <div className="mt-3 rounded-xl border border-blue-200 bg-blue-50 p-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-blue-700">Respuesta de Turesma</p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-blue-950">{request.respuesta_admin}</p>
            </div>}
          </article>;
        })}
      </section>
    </div>
  );
}
