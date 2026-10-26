#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod launcher;
fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let check = args.iter().any(|arg| arg == "--check");
    match launcher::run_args(&args) {
        Ok(result) => println!("{result}"),
        Err(error) => {
            eprintln!("{}", serde_json::json!({"ok":false,"error":error}));
            if !check {
                launcher::record_error(&error);
                launcher::show_error(&error);
            }
            std::process::exit(1);
        }
    }
}
