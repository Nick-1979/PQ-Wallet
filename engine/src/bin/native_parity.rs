use std::io::{self, BufRead};

fn main() {
    for line in io::stdin().lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(2);
            }
        };
        println!(
            "{}",
            String::from_utf8_lossy(&pqsb_core::handle_json(line.as_bytes()))
        );
    }
}
