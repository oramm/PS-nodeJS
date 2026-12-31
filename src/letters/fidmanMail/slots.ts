// Limit na proces. W kolejce nie zajmujemy połączeń SQL.
export function slots(available: number, writeSlots = available) {
    const queue = new Set<() => boolean>();

    return (write = false, signal?: AbortSignal) => new Promise<(() => void) | null>((resolve) => {
        let timer: NodeJS.Timeout;
        const clear = () => {
            queue.delete(enter);
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
        };
        const cancel = () => {
            clear();
            resolve(null);
        };
        const enter = () => {
            if (!available || (write && !writeSlots)) return false;
            clear();
            available--;
            if (write) writeSlots--;
            let held = true;
            resolve(() => {
                if (!held) return;
                held = false;
                available++;
                if (write) writeSlots++;
                // Najstarsze żądanie, które może wystartować. Odczyt omija czekające zapisy.
                for (const next of queue) if (next()) break;
            });
            return true;
        };
        if (signal?.aborted) return resolve(null);
        if (enter()) return;
        if (queue.size >= 48) return resolve(null);
        queue.add(enter);
        timer = setTimeout(cancel, 3000);
        signal?.addEventListener('abort', cancel, { once: true });
    });
}
