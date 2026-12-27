// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! One request in flight per key, shared by everyone who asks meanwhile.
//! It holds nothing once the request ends: caching is the caller's.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::{Mutex, MutexGuard};

use futures_util::future::{BoxFuture, FutureExt, Shared};

type Flight<T> = Shared<BoxFuture<'static, Option<T>>>;

struct Flights<T: Clone> {
    next_id: u64,
    by_key: BTreeMap<String, (u64, Flight<T>)>,
}

pub(crate) struct SingleFlight<T: Clone>(Mutex<Flights<T>>);

impl<T: Clone + Send + Sync + 'static> SingleFlight<T> {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(Flights { next_id: 0, by_key: BTreeMap::new() }))
    }

    fn lock(&self) -> MutexGuard<'_, Flights<T>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn is_current(&self, key: &str, id: u64) -> bool {
        self.lock().by_key.get(key).is_some_and(|(current, _)| *current == id)
    }

    /// Join the request in flight for `key`, or start `job`. `keep` gets the
    /// answer before any caller does (to cache it), unless `forget` dropped
    /// the request meanwhile. The job runs as its own task, so a caller that
    /// gives up does not take the others' answer with it. `None` only when
    /// the job panicked.
    pub(crate) async fn run(
        &'static self,
        key: &str,
        job: impl Future<Output = T> + Send + 'static,
        keep: impl FnOnce(&T) + Send + 'static,
    ) -> Option<T> {
        let flight = {
            let mut flights = self.lock();
            if let Some((_, flight)) = flights.by_key.get(key) {
                flight.clone()
            } else {
                flights.next_id += 1;
                let landing = Landing { flights: self, key: key.to_string(), id: flights.next_id };
                let task = tokio::spawn(async move {
                    let out = job.await;
                    if self.is_current(&landing.key, landing.id) {
                        keep(&out);
                    }
                    drop(landing);
                    out
                });
                let flight = async move { task.await.ok() }.boxed().shared();
                let id = flights.next_id;
                flights.by_key.insert(key.to_string(), (id, flight.clone()));
                flight
            }
        };
        flight.await
    }

    /// The next caller starts a new request, and the one in flight (if any)
    /// still answers its own callers but is not kept.
    pub(crate) fn forget(&self, key: &str) {
        self.lock().by_key.remove(key);
    }
}

/// Takes the finished request off the map, a panicked one included.
struct Landing<T: Clone + Send + Sync + 'static> {
    flights: &'static SingleFlight<T>,
    key: String,
    id: u64,
}

impl<T: Clone + Send + Sync + 'static> Drop for Landing<T> {
    fn drop(&mut self) {
        let mut flights = self.flights.lock();
        if flights.by_key.get(&self.key).is_some_and(|(current, _)| *current == self.id) {
            flights.by_key.remove(&self.key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
    use std::time::Duration;

    const SHORT: Duration = Duration::from_millis(50);

    #[tokio::test]
    async fn callers_share_one_request_and_a_later_one_starts_anew() {
        static FLIGHTS: SingleFlight<u32> = SingleFlight::new();
        static CALLS: AtomicU32 = AtomicU32::new(0);
        let ask = || {
            FLIGHTS.run("a", async { tokio::time::sleep(SHORT).await; CALLS.fetch_add(1, SeqCst) + 1 }, |_| {})
        };
        assert_eq!(tokio::join!(ask(), ask(), ask()), (Some(1), Some(1), Some(1)));
        assert_eq!(ask().await, Some(2));
        assert!(FLIGHTS.lock().by_key.is_empty());
    }

    #[tokio::test]
    async fn a_caller_that_gives_up_does_not_stop_the_request() {
        static FLIGHTS: SingleFlight<u32> = SingleFlight::new();
        static KEPT: AtomicU32 = AtomicU32::new(0);
        let ask = FLIGHTS.run("a", async { tokio::time::sleep(SHORT).await; 7 }, |v| KEPT.store(*v, SeqCst));
        assert!(tokio::time::timeout(Duration::from_millis(5), ask).await.is_err());
        tokio::time::sleep(SHORT * 3).await;
        assert_eq!(KEPT.load(SeqCst), 7);
        assert!(FLIGHTS.lock().by_key.is_empty());
    }

    #[tokio::test]
    async fn a_forgotten_request_answers_but_is_not_kept() {
        static FLIGHTS: SingleFlight<u32> = SingleFlight::new();
        static KEPT: AtomicU32 = AtomicU32::new(0);
        let keep = |v: &u32| KEPT.store(*v, SeqCst);
        let old = FLIGHTS.run("a", async { tokio::time::sleep(SHORT).await; 1 }, keep);
        let new = async {
            tokio::time::sleep(SHORT / 5).await;
            FLIGHTS.forget("a");
            FLIGHTS.run("a", async { 2 }, keep).await
        };
        assert_eq!(tokio::join!(old, new), (Some(1), Some(2)));
        assert_eq!(KEPT.load(SeqCst), 2);
    }

    #[tokio::test]
    async fn a_panicked_request_does_not_block_the_key() {
        static FLIGHTS: SingleFlight<u32> = SingleFlight::new();
        assert_eq!(FLIGHTS.run("a", async { panic!("test panic") }, |_| {}).await, None);
        assert_eq!(FLIGHTS.run("a", async { 3 }, |_| {}).await, Some(3));
    }
}
