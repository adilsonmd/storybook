/**
 * rate-limit.js — Limite de tentativas em memória, com janela fixa e tamanho máximo.
 */

function createRateLimiter({ limit, windowMs, maxKeys = 10000, now = Date.now }) {
  const entries = new Map();

  function makeRoom() {
    for (const [key, entry] of entries) {
      if (entry.resetAt <= now()) entries.delete(key);
    }
    if (entries.size < maxKeys) return;
    // Descarta primeiro a mais antiga que ainda não está bloqueada
    let victim = entries.keys().next().value;
    for (const [key, entry] of entries) {
      if (entry.count < limit) {
        victim = key;
        break;
      }
    }
    entries.delete(victim);
  }

  return {
    /**
     * Reserva uma tentativa antes de executá-la (assim pedidos simultâneos também contam).
     * Devolve 0 se liberada, ou os segundos até poder tentar de novo.
     */
    take(key) {
      let entry = entries.get(key);
      if (!entry || entry.resetAt <= now()) {
        entries.delete(key);
        if (entries.size >= maxKeys) makeRoom();
        entry = { count: 0, resetAt: now() + windowMs };
        entries.set(key, entry);
      }
      if (entry.count >= limit) return Math.max(1, Math.ceil((entry.resetAt - now()) / 1000));
      entry.count++;
      return 0;
    },
    /** Reservas na janela atual. */
    count(key) {
      const entry = entries.get(key);
      return entry && entry.resetAt > now() ? entry.count : 0;
    },
    /** Devolve uma reserva que não resultou em falha. */
    undo(key) {
      const entry = entries.get(key);
      if (entry && entry.count > 0) entry.count--;
    },
    reset(key) {
      entries.delete(key);
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createRateLimiter };
