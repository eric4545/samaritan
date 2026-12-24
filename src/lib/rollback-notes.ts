import type { RollbackStep } from '../models/operation';
import { formatTimelineForDisplay } from './timeline-format';

/** One fact about a rollback entry, for a format to draw its own way. */
export interface RollbackNote {
  icon: string;
  text: string;
}

/**
 * What an entry says besides its work: the notes a step shows next to its
 * name. Every manual format draws them from here, above the entry's work, so
 * a new one cannot reach some formats and be lost in the others.
 */
export function rollbackNotes(
  rb: RollbackStep,
  resolve: (text: string) => string = (text) => text,
): { description?: string; notes: RollbackNote[] } {
  const notes: RollbackNote[] = [];
  if (rb.type === 'approval')
    notes.push({
      icon: '✋',
      text: 'Approval: approve or reject before going on',
    });
  if (rb.needs?.length)
    notes.push({ icon: '📋', text: `Depends on: ${rb.needs.join(', ')}` });
  const tickets = [rb.ticket ?? []].flat();
  if (tickets.length)
    notes.push({ icon: '🎫', text: `Tickets: ${tickets.join(', ')}` });
  if (rb.timeline)
    notes.push({
      icon: '⏱️',
      text: `Timeline: ${formatTimelineForDisplay(rb.timeline)}`,
    });
  const description = rb.description?.trim();
  return {
    ...(description ? { description: resolve(description) } : {}),
    notes,
  };
}
