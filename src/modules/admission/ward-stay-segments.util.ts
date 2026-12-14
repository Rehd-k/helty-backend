export type WardHistoryEventLike = {
  id?: string;
  fromWardId?: string | null;
  toWardId?: string | null;
  fromBedId?: string | null;
  toBedId?: string | null;
  reason?: string | null;
  changedAt: Date;
  fromWard?: { id: string; name: string } | null;
  toWard?: { id: string; name: string } | null;
  fromBed?: { id: string; bedNumber: string } | null;
  toBed?: { id: string; bedNumber: string } | null;
  changedBy?: {
    id: string;
    firstName?: string | null;
    lastName?: string | null;
  } | null;
};

export type WardStaySegment = {
  wardId: string | null;
  wardName: string | null;
  bedId: string | null;
  bedNumber: string | null;
  fromAt: string;
  toAt: string | null;
  ongoing: boolean;
  durationMs: number;
  durationDays: number;
  durationHours: number;
  durationLabel: string;
  reason: string | null;
};

function formatDurationLabel(ms: number): string {
  const safe = Math.max(0, ms);
  const totalMinutes = Math.floor(safe / (1000 * 60));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    if (hours > 0) return `${days}d ${hours}h`;
    return days === 1 ? '1 day' : `${days} days`;
  }
  if (hours > 0) {
    if (minutes > 0) return `${hours}h ${minutes}m`;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  if (minutes <= 0) return '< 1 min';
  return minutes === 1 ? '1 min' : `${minutes} min`;
}

/**
 * Turns AdmissionWardHistory events into stay segments.
 * Segment i runs from event i.changedAt until event i+1.changedAt
 * (or dischargeAt / now for the last segment).
 */
export function buildWardStaySegments(
  history: WardHistoryEventLike[],
  dischargeAt?: Date | null,
  now: Date = new Date(),
): WardStaySegment[] {
  if (!history.length) return [];

  const ordered = [...history].sort(
    (a, b) => a.changedAt.getTime() - b.changedAt.getTime(),
  );

  const endCap = dischargeAt ?? null;

  return ordered.map((event, index) => {
    const next = ordered[index + 1];
    const fromAt = event.changedAt;
    const toAt = next?.changedAt ?? endCap;
    const ongoing = !next && !endCap;
    const effectiveEnd = toAt ?? now;
    const durationMs = Math.max(0, effectiveEnd.getTime() - fromAt.getTime());
    const durationDays = Math.floor(durationMs / (1000 * 60 * 60 * 24));
    const durationHours = Math.floor(
      (durationMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
    );

    return {
      wardId: event.toWardId ?? event.toWard?.id ?? null,
      wardName: event.toWard?.name ?? null,
      bedId: event.toBedId ?? event.toBed?.id ?? null,
      bedNumber: event.toBed?.bedNumber ?? null,
      fromAt: fromAt.toISOString(),
      toAt: toAt ? toAt.toISOString() : null,
      ongoing,
      durationMs,
      durationDays,
      durationHours,
      durationLabel: formatDurationLabel(durationMs),
      reason: event.reason ?? null,
    };
  });
}
