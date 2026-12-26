// Keeps the chosen avatar file between runs.
function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("ciel-lite", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

export async function saveAvatar(data: ArrayBuffer) {
  const tx = (await db()).transaction("files", "readwrite");
  tx.objectStore("files").put(data, "avatar");
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Avatar save cancelled"));
  });
}

export async function loadAvatar(): Promise<ArrayBuffer | undefined> {
  const request = (await db()).transaction("files").objectStore("files").get("avatar");
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
