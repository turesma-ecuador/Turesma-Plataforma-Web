"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  CalendarClock,
  CheckCircle2,
  CircleHelp,
  History,
  LayoutDashboard,
  MapPinned,
  Truck,
  UserRound,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";

type TourStep = {
  title: string;
  description: string;
  target: string;
  href: string;
  icon: LucideIcon;
};

const STEPS: TourStep[] = [
  {
    title: "Inicio",
    description: "Aquí ves un resumen de tus viajes, los indicadores y el vehículo que tienes asignado. Usa los accesos rápidos para ir a otras secciones.",
    target: "conductor-home-overview",
    href: "/vehiculo",
    icon: LayoutDashboard,
  },
  {
    title: "Notificaciones",
    description: "Revisa aquí los avisos relacionados con tu cuenta y tus viajes. El botón de ayuda permanece disponible para repetir esta guía.",
    target: "conductor-notifications",
    href: "/vehiculo",
    icon: Bell,
  },
  {
    title: "Viajes Activos",
    description: "Consulta las asignaciones, fechas, rutas y datos de contacto. Si compartes ubicación, permite el acceso al GPS y mantén abierta esta sección; el navegador no la envía en segundo plano. Administración coordina y registra el inicio y la finalización.",
    target: "conductor-active-intro",
    href: "/vehiculo/activas",
    icon: Truck,
  },
  {
    title: "Historial",
    description: "Consulta viajes finalizados o cancelados y el resumen que aparece en esta sección.",
    target: "conductor-history-overview",
    href: "/vehiculo/historial",
    icon: History,
  },
  {
    title: "Mantenimiento",
    description: "Registra el mantenimiento realizado y el kilometraje actual. También puedes dejar indicada la fecha o el kilometraje estimado del próximo servicio.",
    target: "conductor-maintenance-overview",
    href: "/vehiculo/mantenimiento",
    icon: Wrench,
  },
  {
    title: "Mi disponibilidad",
    description: "Consulta los compromisos registrados para tu vehículo. Si surge un viaje externo o no puedes trabajar, informa a Administración para que actualice la agenda.",
    target: "conductor-availability-overview",
    href: "/vehiculo/disponibilidad",
    icon: CalendarClock,
  },
  {
    title: "Registrar Ruta",
    description: "Esta opción sirve para registrar un viaje que ya realizaste y acordaste directamente con el cliente; no es para actualizar el avance de una asignación de Administración. Completa cliente, fecha, pasajeros, origen, destino y valor cobrado.",
    target: "conductor-route-overview",
    href: "/vehiculo/ruta",
    icon: MapPinned,
  },
  {
    title: "Perfil",
    description: "Actualiza tu nombre, teléfono o foto, y cambia tu contraseña si lo necesitas.",
    target: "conductor-profile-overview",
    href: "/vehiculo/perfil",
    icon: UserRound,
  },
];

const subscribeToHydration = () => () => {};
const getHydrationSnapshot = () => true;
const getServerHydrationSnapshot = () => false;

function findVisibleTarget(selector: string) {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-tour-target="${selector}"]`))
    .find((element) => element.getClientRects().length > 0);
}

function getTargetBounds(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  const padding = 8;
  const top = Math.max(0, rect.top - padding);
  const left = Math.max(0, rect.left - padding);
  const right = Math.min(window.innerWidth, rect.right + padding);
  const bottom = Math.min(window.innerHeight, rect.bottom + padding);
  return {
    top,
    left,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

type ConductorGuidedTourProps = {
  autoStart: boolean;
  userId?: string | number;
};

export function ConductorGuidedTour({ autoStart, userId }: ConductorGuidedTourProps) {
  const router = useRouter();
  const pathname = usePathname();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tourDialogRef = useRef<HTMLElement | null>(null);
  const welcomeDialogRef = useRef<HTMLElement | null>(null);
  const welcomeStartButtonRef = useRef<HTMLButtonElement | null>(null);
  const welcomedStorageKeyRef = useRef<string | null>(null);
  const mounted = useSyncExternalStore(
    subscribeToHydration,
    getHydrationSnapshot,
    getServerHydrationSnapshot,
  );
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [targetBounds, setTargetBounds] = useState<{
    selector: string;
    bounds: ReturnType<typeof getTargetBounds>;
  } | null>(null);
  const currentStep = STEPS[stepIndex];
  const storageKey = userId ? `turesma_conductor_portal_tour_v1_${userId}` : null;

  useEffect(() => {
    if (!mounted || !autoStart || !storageKey || welcomedStorageKeyRef.current === storageKey) return;
    try {
      if (window.localStorage.getItem(storageKey) === "true") {
        welcomedStorageKeyRef.current = storageKey;
        return;
      }
    } catch (storageError) {
      console.error("No se pudo consultar si la guía del conductor ya fue mostrada:", storageError);
    }
    const timer = window.setTimeout(() => {
      welcomedStorageKeyRef.current = storageKey;
      setWelcomeOpen(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoStart, mounted, storageKey]);

  const markWelcomeSeen = useCallback(() => {
    if (!storageKey) return;
    try {
      window.localStorage.setItem(storageKey, "true");
    } catch (storageError) {
      console.error("No se pudo guardar que la guía del conductor fue mostrada:", storageError);
    }
  }, [storageKey]);

  const closeTour = useCallback(() => {
    setIsOpen(false);
    setWelcomeOpen(false);
    setTargetBounds(null);
    markWelcomeSeen();
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }, [markWelcomeSeen]);

  const startTour = useCallback(() => {
    markWelcomeSeen();
    setWelcomeOpen(false);
    setStepIndex(0);
    setTargetBounds(null);
    setIsOpen(true);
  }, [markWelcomeSeen]);

  const moveToStep = (nextStep: number) => {
    setTargetBounds(null);
    setStepIndex(nextStep);
  };

  useEffect(() => {
    if (!isOpen || pathname === currentStep.href) return;
    router.push(currentStep.href);
  }, [currentStep.href, isOpen, pathname, router]);

  useEffect(() => {
    if (!isOpen || pathname !== currentStep.href) return;

    let active = true;
    let timeout: ReturnType<typeof setTimeout>;
    let frame: number | null = null;
    const refreshBounds = () => {
      const target = findVisibleTarget(currentStep.target);
      if (!target) {
        setTargetBounds((current) => current?.selector === currentStep.target ? null : current);
        return;
      }
      const bounds = getTargetBounds(target);
      setTargetBounds({ selector: currentStep.target, bounds });
    };
    const scheduleRefresh = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (active) refreshBounds();
      });
    };
    const locateTarget = (attempt = 0) => {
      const target = findVisibleTarget(currentStep.target);
      if (!target) {
        if (attempt < 30) timeout = setTimeout(() => locateTarget(attempt + 1), 100);
        return;
      }
      target.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      timeout = setTimeout(() => {
        if (active) refreshBounds();
      }, 250);
    };

    locateTarget();
    window.addEventListener("resize", scheduleRefresh);
    window.addEventListener("scroll", scheduleRefresh, true);
    return () => {
      active = false;
      clearTimeout(timeout);
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", scheduleRefresh);
      window.removeEventListener("scroll", scheduleRefresh, true);
    };
  }, [currentStep.href, currentStep.target, isOpen, pathname]);

  useEffect(() => {
    if (!isOpen && !welcomeOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeTour();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = welcomeOpen ? welcomeDialogRef.current : tourDialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeTour, isOpen, welcomeOpen]);

  useEffect(() => {
    if (welcomeOpen) welcomeStartButtonRef.current?.focus();
    else if (isOpen) tourDialogRef.current?.focus();
  }, [isOpen, stepIndex, welcomeOpen]);

  const overlay = (() => {
    if (!isOpen || !mounted) return null;
    const bounds = targetBounds?.selector === currentStep.target ? targetBounds.bounds : null;
    const panelHeight = Math.min(250, window.innerHeight - 24);
    const gap = 12;
    const spaceAbove = bounds ? bounds.top - gap : 0;
    const spaceBelow = bounds ? window.innerHeight - bounds.bottom - gap : 0;
    let panelTop = window.innerHeight - panelHeight - gap;
    if (bounds && spaceBelow >= panelHeight) panelTop = bounds.bottom + gap;
    else if (bounds && spaceAbove >= panelHeight) panelTop = bounds.top - panelHeight - gap;
    else if (bounds && spaceAbove > spaceBelow) panelTop = gap;

    const blockers = bounds ? [
      { top: 0, left: 0, width: window.innerWidth, height: bounds.top },
      { top: bounds.bottom, left: 0, width: window.innerWidth, height: window.innerHeight - bounds.bottom },
      { top: bounds.top, left: 0, width: bounds.left, height: bounds.height },
      { top: bounds.top, left: bounds.right, width: window.innerWidth - bounds.right, height: bounds.height },
    ] : [{ top: 0, left: 0, width: window.innerWidth, height: window.innerHeight }];
    const StepIcon = currentStep.icon;

    return createPortal(
      <>
        {blockers.map((style, index) => (
          <div
            key={index}
            aria-hidden="true"
            className="fixed z-[10000] bg-slate-950/30"
            style={style}
          />
        ))}
        {bounds && (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-[10001] rounded-xl border-2 border-red-500 shadow-[0_0_0_3px_rgba(227,30,36,0.12)]"
            style={{ top: bounds.top, left: bounds.left, width: bounds.width, height: bounds.height }}
          />
        )}
        <section
          ref={tourDialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="conductor-tour-title"
          aria-describedby="conductor-tour-description"
          tabIndex={-1}
          className="fixed left-1/2 z-[10002] max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-md -translate-x-1/2 overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl shadow-slate-950/20"
          style={{ top: panelTop }}
        >
          <div className="flex items-start justify-between gap-3 p-4 pb-2">
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-50 text-red-700">
                <StepIcon size={18} aria-hidden="true" />
              </span>
              <div>
                <p className="text-[10px] font-black uppercase tracking-widest text-red-600">Guía del conductor</p>
                <h2 id="conductor-tour-title" className="text-base font-black leading-tight text-slate-950">{currentStep.title}</h2>
                <p className="text-xs font-semibold text-slate-500">Paso {stepIndex + 1} de {STEPS.length}</p>
              </div>
            </div>
            <button type="button" onClick={closeTour} aria-label="Cerrar guía" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100">
              <X size={18} />
            </button>
          </div>
          <div className="px-4 pb-4">
            <p id="conductor-tour-description" aria-live="polite" className="text-sm leading-relaxed text-slate-700">
              {currentStep.description}
            </p>
            <div className="mt-3 flex gap-1" role="progressbar" aria-label="Progreso de la guía" aria-valuemin={1} aria-valuemax={STEPS.length} aria-valuenow={stepIndex + 1}>
              {STEPS.map((step, index) => (
                <span key={step.target} className={`h-1 flex-1 rounded-full ${index <= stepIndex ? "bg-red-600" : "bg-slate-200"}`} />
              ))}
            </div>
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-100 pt-3">
              <div className="flex items-center gap-2">
                <button type="button" onClick={closeTour} className="rounded-lg px-2 py-2 text-xs font-bold text-slate-500 hover:bg-slate-100">Salir</button>
                {stepIndex > 0 && (
                  <button type="button" onClick={() => moveToStep(stepIndex - 1)} className="inline-flex min-h-10 items-center gap-1 rounded-lg px-2 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100">
                    <ArrowLeft size={15} aria-hidden="true" /> Anterior
                  </button>
                )}
              </div>
              {stepIndex < STEPS.length - 1 ? (
                <button type="button" onClick={() => moveToStep(stepIndex + 1)} className="inline-flex min-h-10 items-center gap-1 rounded-lg bg-red-600 px-4 py-2 text-xs font-black text-white hover:bg-red-700">
                  Siguiente <ArrowRight size={15} aria-hidden="true" />
                </button>
              ) : (
                <button type="button" onClick={closeTour} className="inline-flex min-h-10 items-center gap-1 rounded-lg bg-red-600 px-4 py-2 text-xs font-black text-white hover:bg-red-700">
                  Finalizar <CheckCircle2 size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </section>
      </>,
      document.body,
    );
  })();

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={startTour}
        aria-label="Abrir guía del portal del conductor"
        title="Abrir guía del portal"
        className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-black text-red-700 transition hover:border-red-300 hover:bg-red-100"
      >
        <CircleHelp size={17} aria-hidden="true" />
        <span className="hidden sm:inline">Guía</span>
      </button>
      {mounted && welcomeOpen && createPortal(
        <div className="fixed inset-0 z-[10000] flex items-center justify-center overflow-y-auto bg-slate-950/65 p-4 backdrop-blur-sm">
          <section ref={welcomeDialogRef} role="dialog" aria-modal="true" aria-labelledby="conductor-tour-welcome-title" className="my-auto w-full max-w-lg rounded-3xl border border-white/70 bg-white p-5 shadow-2xl sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-[10px] font-black uppercase tracking-[0.18em] text-red-600">Ayuda para conductores</p>
                <h2 id="conductor-tour-welcome-title" className="mt-1 text-xl font-black tracking-tight text-slate-950">Conoce tu portal Turesma</h2>
              </div>
              <button type="button" onClick={closeTour} aria-label="Cerrar guía" className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-500">
                <X size={18} />
              </button>
            </div>
            <p className="mt-4 rounded-2xl border border-blue-100 bg-blue-50 p-4 text-sm leading-relaxed text-blue-950">
              Te mostraremos para qué sirve cada sección y cómo usarla. Puedes salir en cualquier momento o volver a abrir esta guía desde el botón «Guía».
            </p>
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button type="button" onClick={closeTour} className="rounded-xl border border-slate-200 px-4 py-3 text-sm font-bold text-slate-600 hover:bg-slate-50">
                Ahora no
              </button>
              <button ref={welcomeStartButtonRef} type="button" onClick={startTour} className="inline-flex items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-3 text-sm font-black text-white hover:bg-red-700">
                Empezar guía <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
          </section>
        </div>,
        document.body,
      )}
      {overlay}
    </>
  );
}
