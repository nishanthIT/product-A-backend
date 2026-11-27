// Per-user socket rooms and keys must include the account type: Admin, Customer and
// Empolyee ids come from separate tables and collide (customer 5 ≠ employee 5).
export const userRoom = (userType, userId) => `user_${userType}_${userId}`;
export const userKey = (userType, userId) => `${userType}:${userId}`;

let ioInstance = null;

export function setRealtimeServer(io) {
  ioInstance = io;
}

export function emitToUser(io, userType, userId, event, payload) {
  (io ?? ioInstance)?.to(userRoom(userType, userId)).emit(event, payload);
}

/** Drops live sockets so removed access cannot keep receiving room broadcasts. */
export function disconnectUser(userType, userId) {
  ioInstance?.in(userRoom(userType, userId)).disconnectSockets(true);
}

/** Remove protected catalogue subscriptions on every adapter-connected replica. */
export async function evictCatalogueSubscriptions(subjectKey) {
  if (!ioInstance || !/^(CUSTOMER|EMPLOYEE):[1-9]\d*$/.test(subjectKey || '')) return;
  const [userType, userId] = subjectKey.split(':');
  try {
    const sockets = await ioInstance.in(userRoom(userType, userId)).fetchSockets();
    await Promise.all(sockets.flatMap(socket => [...socket.rooms]
      .filter(room => /^shop_.+_lists$/.test(room))
      .map(room => socket.leave(room))));
  } catch {
    // Preserve the committed block and use the adapter's broadcast disconnect
    // as a fallback if fetching remote subscriptions failed. Chat can reconnect.
    console.error('Catalogue subscription eviction failed; disconnecting account sockets');
    disconnectUser(userType, userId);
  }
}

export function emitSecurityIncident(incident) {
  ioInstance?.to('security_admins').emit('security_incident', { id: incident.id, category: incident.category, severity: incident.severity });
}
