mod bench;
mod json;
mod outline;
mod pre_invocation;
mod session_start;
mod sha256;
mod stdin_json;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn print_help() {
    println!(
        "neon-fast-rs v{VERSION}
Usage:
  neon-fast-rs hook session-start
  neon-fast-rs hook pre-invocation
  neon-fast-rs bench analyze [--local] [--recent N] [--main-only] [--json] [paths...]
  neon-fast-rs outline [--max-chars N] <paths...>
  neon-fast-rs --version"
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        print_help();
        std::process::exit(1);
    }

    match args[1].as_str() {
        "--version" | "-V" => {
            println!("neon-fast-rs v{VERSION}");
        }
        "--help" | "-h" => {
            print_help();
        }
        "hook" => match args.get(2).map(|s| s.as_str()) {
            Some("session-start") => session_start::run_session_start(),
            Some("pre-invocation") => pre_invocation::run_pre_invocation(),
            _ => {
                println!("{{}}");
            }
        },
        "bench" => {
            let code = bench::run_bench_cli(&args[2..]);
            std::process::exit(code);
        }
        "outline" => {
            let code = outline::run_outline_cli(&args[2..]);
            std::process::exit(code);
        }
        _ => {
            print_help();
            std::process::exit(1);
        }
    }
}
