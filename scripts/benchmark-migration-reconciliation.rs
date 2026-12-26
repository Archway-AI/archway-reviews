// Synthetic benchmark only. Input consists of two nonempty TSV snapshots separated by a blank line.
// No merchant input, JSON parsing, side effects or fallback.
use std::collections::BTreeMap;
use std::fmt::Write;
use std::io;
use std::time::Instant;

type Stars = [i64; 5];

fn reconcile(input: &str) -> Option<String> {
    let (reference, candidate) = input.split_once("\n\n")?;
    let mut subjects = BTreeMap::<&str, [Option<Stars>; 2]>::new();
    for (side, snapshot) in [reference, candidate].iter().enumerate() {
        if snapshot.is_empty() {
            return None;
        }
        for row in snapshot.lines() {
            let mut cells = row.split('\t');
            let subject = cells.next()?;
            let (scope, id) = subject.split_once('/')?;
            if !matches!(scope, "store" | "product" | "group")
                || !(1..=128).contains(&id.len())
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_:./-".contains(&c))
            {
                return None;
            }
            let mut stars = [0; 5];
            for count in &mut stars {
                *count = cells.next()?.parse().ok()?;
                if !(0..=9_007_199_254_740_991).contains(count) {
                    return None;
                }
            }
            let pair = subjects.entry(subject).or_default();
            if cells.next().is_some() || pair[side].replace(stars).is_some() {
                return None;
            }
        }
    }
    let mut diff = String::new();
    for (subject, pair) in &subjects {
        let (reason, delta) = match pair {
            [None, Some(_)] => ("only_in_candidate", "null".to_string()),
            [Some(_), None] => ("missing_in_candidate", "null".to_string()),
            [Some(a), Some(b)] if a != b => {
                let by_star: Stars = std::array::from_fn(|i| b[i] - a[i]);
                ("rating_delta", format!("{by_star:?}"))
            }
            _ => continue,
        };
        if !diff.is_empty() {
            diff.push(',');
        }
        // Subject strings contain only the allowlisted ASCII keys above.
        write!(
            diff,
            r#"{{"subject":"{subject}","reason":"{reason}","byStar":{delta}}}"#
        )
        .ok()?;
    }
    Some(format!(
        r#"{{"matched":{},"subjects":{},"differences":[{diff}]}}"#,
        diff.is_empty(),
        subjects.len()
    ))
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--startup") {
        return;
    }
    let input = io::read_to_string(io::stdin()).unwrap();
    let start = Instant::now();
    let Some(report) = reconcile(&input) else {
        std::process::exit(2);
    };
    eprintln!("{}", start.elapsed().as_nanos());
    println!("{report}");
}
