//! Lets the user cut off the reply being written.

use std::{future::Future, pin::pin, sync::Mutex};

use futures_util::future::{select, Either};
use tauri::async_runtime::{channel, Receiver, Sender};

#[derive(Default)]
pub struct Stopper(Mutex<Option<Sender<()>>>);

impl Stopper {
    /// The signal for the reply that is starting now.
    pub fn arm(&self) -> Receiver<()> {
        let (sender, receiver) = channel(1);
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(sender);
        receiver
    }

    fn fire(&self) {
        if let Some(sender) = self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = sender.try_send(());
        }
    }
}

#[tauri::command]
pub fn stop_chat(stopper: tauri::State<'_, Stopper>) {
    stopper.fire();
}

/// `None` when stopped first, which drops the work and with it the connection to the model.
pub async fn until_stopped<T>(stop: &mut Receiver<()>, work: impl Future<Output = T>) -> Option<T> {
    match select(pin!(work), pin!(stop.recv())).await {
        Either::Left((done, _)) => Some(done),
        Either::Right(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use std::future::{pending, ready};

    use tauri::async_runtime::block_on;

    use super::*;

    #[test]
    fn stopping_abandons_the_work_but_only_the_armed_one() {
        let stopper = Stopper::default();
        stopper.fire();
        let mut stop = stopper.arm();
        assert_eq!(block_on(until_stopped(&mut stop, ready(1))), Some(1));
        stopper.fire();
        assert_eq!(block_on(until_stopped(&mut stop, pending::<i32>())), None);
    }
}
