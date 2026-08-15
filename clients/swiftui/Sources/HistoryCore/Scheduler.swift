import Foundation

/// A cancellable piece of scheduled work (settle timer, debounce, flash).
public protocol ScheduledWork {
    func cancel()
}

/// Injected clock. `HistoryStore` never calls `Task.sleep` directly so tests can drive
/// the settle timer and the search debounce deterministically (`ManualScheduler` in the
/// test target).
@MainActor
public protocol WorkScheduler {
    func schedule(after seconds: TimeInterval, _ body: @escaping @MainActor () -> Void) -> ScheduledWork
}

/// Production scheduler: a `Task` that sleeps, then runs `body` on the main actor unless
/// cancelled.
@MainActor
public final class TaskScheduler: WorkScheduler {
    public init() {}

    public func schedule(after seconds: TimeInterval, _ body: @escaping @MainActor () -> Void) -> ScheduledWork {
        let ns = UInt64(max(0, seconds) * 1_000_000_000)
        let task = Task { @MainActor in
            try? await Task.sleep(nanoseconds: ns)
            guard !Task.isCancelled else { return }
            body()
        }
        return TaskWork(task: task)
    }

    private struct TaskWork: ScheduledWork {
        let task: Task<Void, Never>
        func cancel() { task.cancel() }
    }
}
