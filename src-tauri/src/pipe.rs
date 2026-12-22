// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! The session's named-pipe server (overlapped: a pending read must not block writes).
use std::io;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::sync::mpsc;

pub fn pipe_path(name: &str) -> String {
    format!(r"\\.\pipe\{name}")
}

/// Creates the pipe now, so it exists before pwsh starts, and hands every connected client to the
/// receiver. Accepting stops when the receiver is dropped. Needs a tokio runtime.
pub fn listen(name: &str) -> io::Result<mpsc::UnboundedReceiver<NamedPipeServer>> {
    let path = pipe_path(name);
    // first_pipe_instance: fail rather than join a pipe someone else created under our name.
    let mut server = ServerOptions::new().first_pipe_instance(true).create(&path)?;
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                r = server.connect() => {
                    if r.is_err() {
                        continue;
                    }
                    let Ok(next) = ServerOptions::new().create(&path) else { break };
                    let client = std::mem::replace(&mut server, next);
                    if tx.send(client).is_err() {
                        break;
                    }
                }
                _ = tx.closed() => break,
            }
        }
    });
    Ok(rx)
}
