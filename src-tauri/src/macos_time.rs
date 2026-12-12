use std::{ptr::NonNull, sync::Arc, time::Duration};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchTime, MainThreadBound};
use objc2::{rc::Retained, runtime::ProtocolObject, MainThreadMarker, Message};
use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
use objc2_foundation::{
    NSCalendarDayChangedNotification, NSNotification, NSNotificationCenter, NSNotificationName,
    NSObjectProtocol, NSOperationQueue, NSSystemClockDidChangeNotification,
    NSSystemTimeZoneDidChangeNotification,
};
use tauri::Manager;

struct Observer {
    center: Retained<NSNotificationCenter>,
    token: Retained<ProtocolObject<dyn NSObjectProtocol>>,
}

impl Observer {
    fn register(
        center: &NSNotificationCenter,
        name: &NSNotificationName,
        queue: Option<&NSOperationQueue>,
        callback: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        let block = RcBlock::new(move |_: NonNull<NSNotification>| callback());
        // SAFETY: No sender filter. The callback captures only thread-safe state.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(name), None, queue, &block)
        };
        Self {
            center: center.retain(),
            token,
        }
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        // SAFETY: Each registration is removed once, using its original center.
        unsafe { self.center.removeObserver((*self.token).as_ref()) };
    }
}

// Tauri clears app resources on exit, while the main run loop is still available.
struct TimeObservers {
    _app: Arc<tauri::AppHandle>,
    _observers: MainThreadBound<[Observer; 4]>,
}
impl tauri::Resource for TimeObservers {}

pub(crate) fn observe(app: &tauri::AppHandle) {
    let main = MainThreadMarker::new().expect("time observers require the main thread");
    let center = NSNotificationCenter::defaultCenter();
    let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
    let queue = NSOperationQueue::mainQueue();
    let handle = Arc::new(app.clone());
    let weak = Arc::downgrade(&handle);
    let refresh = move || {
        // Ignore notifications still queued when Tauri disposed of the observers.
        if let Some(app) = weak.upgrade() {
            crate::macos_time_changed(&app);
        }
    };
    let register = |center: &NSNotificationCenter, name: &NSNotificationName| {
        Observer::register(center, name, Some(&queue), refresh.clone())
    };
    // SAFETY: These are immutable notification names exported by Foundation and AppKit.
    let observers = unsafe {
        [
            register(&center, NSCalendarDayChangedNotification),
            register(&center, NSSystemClockDidChangeNotification),
            register(&workspace, NSWorkspaceDidWakeNotification),
            Observer::register(
                &center,
                NSSystemTimeZoneDidChangeNotification,
                Some(&queue),
                move || {
                    // chrono::Local can reuse its previous timezone for one second.
                    let when = DispatchTime::try_from(Duration::from_secs(1)).unwrap();
                    let _ = DispatchQueue::main().after(when, refresh.clone());
                },
            ),
        ]
    };
    app.resources_table().add(TimeObservers {
        _app: handle,
        _observers: MainThreadBound::new(observers, main),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::ns_string;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn stops_receiving_notifications_after_removal() {
        // A private center and synchronous delivery keep this independent of the UI loop.
        let center = NSNotificationCenter::new();
        let name = ns_string!("DogeCalendarTestDayChanged");
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let observer = Observer::register(&center, name, None, move || {
            count.fetch_add(1, Ordering::Relaxed);
        });
        // SAFETY: This private notification has no sender or user data.
        let post = || unsafe { center.postNotificationName_object(name, None) };
        post();
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        drop(observer);
        post();
        assert_eq!(hits.load(Ordering::Relaxed), 1);
    }
}
