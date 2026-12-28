use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

pub struct Packet {
    pub dir: PathBuf,
    pub pin: String,
    pub parts: Vec<[String; 2]>,
}

impl Packet {
    pub fn new(
        label: &str,
        host: &str,
        vendor: &str,
        source: &[Value],
        candidate: &[Value],
        inventory: &[Value],
        page_size: usize,
    ) -> Self {
        let dir =
            std::env::temp_dir().join(format!("ratings-{vendor}-{label}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let write = |name: &str, value: Value| {
            let bytes = serde_json::to_vec(&value).unwrap();
            fs::write(dir.join(name), &bytes).unwrap();
            hex::encode(Sha256::digest(bytes))
        };
        let mut parts = Vec::new();
        let mut pages = |name: &str, rows: &[Value]| {
            let mut chunks = rows.chunks(page_size);
            let mut pins = vec![write(name, json!(chunks.next().unwrap()))];
            for (i, chunk) in chunks.enumerate() {
                let file = format!("{name}-{i}");
                pins.push(write(&file, json!(chunk)));
                parts.push([format!("--{name}-part"), file]);
            }
            pins
        };
        let source = pages("source", source);
        let candidate = pages("candidate", candidate);
        let inventory = pages("inventory", inventory);
        let (version, catalog) = if inventory.len() == 1 {
            ("v1", json!(inventory[0]))
        } else {
            ("v2", json!(inventory))
        };
        let pin = write(
            "receipt",
            json!({
                "schema":format!("archway.reviews.rating-files.{version}"),"vendor":vendor,"host":host,
                "account":"private-account","store":"private-store",
                "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
                "lifecycleGeneration":"1","cutoffUnixMs":123456789,
                "source":source,"candidate":candidate,"inventory":catalog
            }),
        );
        Self { dir, pin, parts }
    }

    pub fn invoke(&self, approval: &[&str], flags: &[&str]) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_reviews-ratings"));
        cmd.current_dir(&self.dir)
            .args(["source", "candidate"])
            .args(approval)
            .args(flags)
            .args(self.parts.iter().flatten())
            .output()
            .unwrap()
    }

    pub fn run(&self, flags: &[&str]) -> Output {
        self.invoke(
            &[
                "--inventory",
                "inventory",
                "--receipt",
                "receipt",
                &self.pin,
            ],
            flags,
        )
    }
}

impl Drop for Packet {
    fn drop(&mut self) {
        for name in ["source", "candidate", "inventory", "receipt"]
            .into_iter()
            .chain(self.parts.iter().map(|[_, file]| file.as_str()))
        {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

pub fn inventory(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .map(|r| json!({"scope":r["scope"],"id":r["id"]}))
        .collect()
}

#[track_caller]
pub fn reject(out: Output) {
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(!error.contains("private") && !error.contains("product/"));
}
