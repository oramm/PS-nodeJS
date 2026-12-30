// Limit na proces. W kolejce nie zajmujemy połączeń SQL.
export function slots(available: number) {
    const queue = new Set<() => void>();

    function wait() {
        return new Promise<boolean>((resolve) => {
            const enter = () => {
                clearTimeout(timer);
                queue.delete(enter);
                resolve(true);
            };
            const timer = setTimeout(() => {
                queue.delete(enter);
                resolve(false);
            }, 3000);
            queue.add(enter);
        });
    }

    return async () => {
        if (available > 0) available--;
        else if (queue.size >= 48 || !(await wait())) return null;

        // Wcześniejsze oddanie miejsca (refresh, rozłączenie) i finally są równoważne.
        let held = true;
        return () => {
            if (!held) return;
            held = false;
            const [next] = queue;
            if (next) next();
            else available++;
        };
    };
}
