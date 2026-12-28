mod ai;
mod batch;
mod exr;
mod ffmpeg;
mod hdr10plus;
mod letterbox;
mod outputs;
mod path_env;
mod preview;

use std::collections::HashMap;
use std::sync::Mutex;

/// Shared state: running ffmpeg jobs, keyed by the job id the frontend picks.
#[derive(Default)]
pub struct Jobs(pub Mutex<HashMap<String, ffmpeg::JobHandle>>);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    path_env::fix_path();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // in-app updates from the latest GitHub release (src/ipc/updater.ts)
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Jobs::default())
        .manage(preview::Previews::default())
        .manage(ai::Ai::default())
        .invoke_handler(tauri::generate_handler![
            ffmpeg::get_capabilities,
            ffmpeg::ffprobe_version,
            ffmpeg::probe_file,
            ffmpeg::list_gpus,
            ffmpeg::list_vulkan_gpus,
            ffmpeg::filter_help,
            letterbox::detect_letterbox,
            ffmpeg::run_job,
            ffmpeg::cancel_job,
            preview::render_frame,
            preview::cancel_frame,
            ffmpeg::read_text_file,
            ffmpeg::write_text_file,
            ffmpeg::list_dir,
            batch::expand_batch,
            batch::paths_exist,
            exr::exr_channels,
            hdr10plus::hdr10plus_crop,
            hdr10plus::hdr10plus_analyse,
            hdr10plus::hdr10plus_encode,
            hdr10plus::hdr10plus_inject,
            hdr10plus::remove_temp_files,
            outputs::finish_part_file,
            outputs::remove_part_files,
            outputs::copy_file_dates,
            ai::ai_has_token,
            ai::ai_set_token,
            ai::ai_request,
            ai::ai_cancel,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
