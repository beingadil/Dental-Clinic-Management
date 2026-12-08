//! Save-as-PDF for the app's print modals — Windows only, no native dependency.
//!
//! The desktop app hosts its UI in WebView2. CoreWebView2_16 exposes
//! `PrintToPdfStream`, which renders the current document — including the
//! active `@media print` layout — into an in-memory PDF stream. One command
//! therefore serves every print surface: what the browser print dialog would
//! produce is what lands in the user's chosen file.
//!
//! Page geometry is passed IN by the caller, because a print setting is only
//! half-applied by CSS: `@page { size; margin }` styles the document, but
//! WebView2's print pipeline lays the page out with its own page-size and
//! margin settings, which take precedence over the CSS box. A statement whose
//! `@page` says 12 mm while the settings say the 0.4 in default prints rows in
//! a different box than the preview drew. The callers therefore send the same
//! millimetre margin (`PRINT_MARGIN_MM`) the print CSS writes, and this module
//! converts it to the inches `ICoreWebView2PrintSettings` expects.
//!
//! Threading: WebView2 objects have thread affinity to the main STA where
//! the controller was created. The flow therefore runs entirely on the main
//! thread inside `Webview::with_webview`'s closure, and
//! `PrintToPdfStreamCompletedHandler::wait_for_async_operation` pumps the
//! Windows message loop while waiting for the async print. The tauri command
//! thread blocks on a channel with a 30 s timeout.

use crate::file_export::base64_decode;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager as _;
use tauri_plugin_opener::OpenerExt;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2_16, ICoreWebView2Environment6, ICoreWebView2PrintSettings,
    COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
};
use webview2_com::PrintToPdfStreamCompletedHandler;
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{IStream, STGM_CREATE, STGM_WRITE};
use windows_core::{Error as WinError, HRESULT, Interface as _, PCWSTR};

const SAVE_TIMEOUT: Duration = Duration::from_secs(30);

/// Paper sizes in inches — WebView2's default paper otherwise follows the
/// (absent) default printer, which can yield Letter. A4 is the app default,
/// but Settings → Print can select Letter, and the saved PDF has to be the
/// paper the preview drew.
const A4_WIDTH_IN: f64 = 8.27;
const A4_HEIGHT_IN: f64 = 11.69;
const LETTER_WIDTH_IN: f64 = 8.5;
const LETTER_HEIGHT_IN: f64 = 11.0;

/// The largest page margin accepted from the caller, in millimetres. The
/// print settings offer 8/12/18 mm; this bound only stops a corrupted value
/// from producing a zero-width printable area.
const MAX_MARGIN_MM: f64 = 50.0;

const E_FAIL: HRESULT = HRESULT(-2147467259i32); // 0x80004005

/// Page dimensions in inches for the chosen paper.
fn page_size_inches(paper: Option<&str>) -> (f64, f64) {
    match paper {
        Some("letter") => (LETTER_WIDTH_IN, LETTER_HEIGHT_IN),
        _ => (A4_WIDTH_IN, A4_HEIGHT_IN),
    }
}

/// The print-settings margin in INCHES, from the same millimetre value the
/// print CSS writes into `@page { margin }`.
///
/// `None` leaves WebView2's own default untouched, which is what every print
/// surface that does not pass a margin (job slips, receipts) expects.
fn margin_inches(margin_mm: Option<f64>) -> Result<Option<f64>, String> {
    let Some(mm) = margin_mm else {
        return Ok(None);
    };
    if !mm.is_finite() || mm < 0.0 || mm > MAX_MARGIN_MM {
        return Err(format!(
            "Invalid page margin {mm}mm (expected 0–{MAX_MARGIN_MM}mm)"
        ));
    }
    Ok(Some(mm / 25.4))
}

/// Blocking `PrintToPdfStream` for the given platform handles. Must run on
/// the main thread (the closure of `with_webview` guarantees that).
///
/// `page_in` is (width, height) in inches and `margin_in` is the page margin
/// in inches; both are already validated by the command.
fn print_to_pdf_blocking(
    controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    environment: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment,
    pdf_path: String,
    page_in: (f64, f64),
    margin_in: Option<f64>,
) -> Result<(), String> {
    unsafe {
        let webview: ICoreWebView2 = controller
            .CoreWebView2()
            .map_err(|e| format!("CoreWebView2: {e}"))?;

        let print_api: ICoreWebView2_16 = webview
            .cast()
            .map_err(|_| {
                "WebView2 runtime is too old for Save-as-PDF (CoreWebView2_16 missing)".to_string()
            })?;

        let env6: ICoreWebView2Environment6 = environment
            .cast()
            .map_err(|_| {
                "WebView2 runtime is too old for print settings (Environment6 missing)".to_string()
            })?;
        let settings: ICoreWebView2PrintSettings = env6
            .CreatePrintSettings()
            .map_err(|e| format!("CreatePrintSettings: {e}"))?;

        settings
            .SetPageWidth(page_in.0)
            .map_err(|e| format!("page width: {e}"))?;
        settings
            .SetPageHeight(page_in.1)
            .map_err(|e| format!("page height: {e}"))?;
        settings
            .SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)
            .map_err(|e| format!("orientation: {e}"))?;
        /* The margin the document's `@page` rule names. WebView2 lays the
           page out with these settings, so leaving them at the 0.4 in default
           while the CSS says 12 mm shifts every row out of the box the preview
           drew. Only set when the caller supplied one: surfaces with their own
           @page geometry (job slips) keep the runtime default. */
        if let Some(margin) = margin_in {
            settings
                .SetMarginTop(margin)
                .map_err(|e| format!("margin top: {e}"))?;
            settings
                .SetMarginBottom(margin)
                .map_err(|e| format!("margin bottom: {e}"))?;
            settings
                .SetMarginLeft(margin)
                .map_err(|e| format!("margin left: {e}"))?;
            settings
                .SetMarginRight(margin)
                .map_err(|e| format!("margin right: {e}"))?;
        }
        settings
            .SetScaleFactor(1.0)
            .map_err(|e| format!("scale: {e}"))?;
        settings
            .SetShouldPrintBackgrounds(true)
            .map_err(|e| format!("backgrounds: {e}"))?;
        settings
            .SetShouldPrintHeaderAndFooter(false)
            .map_err(|e| format!("header/footer: {e}"))?;

        let _unused_stream: IStream =
            CreateStreamOnHGlobal(HGLOBAL(std::ptr::null_mut()), true)
                .map_err(|e| format!("stream: {e}"))?;

        let print_api = print_api.clone();
        let settings = settings.clone();
        let target_path = pdf_path.clone();
        PrintToPdfStreamCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                print_api
                    .PrintToPdfStream(&settings, &handler)
                    .map_err(|e| webview2_com::Error::WindowsError(e.into()))
            }),
            Box::new(move |hr, out_stream: Option<IStream>| {
                hr?;
                let out = out_stream.ok_or_else(|| WinError::from_hresult(E_FAIL))?;
                copy_stream_to_file(&out, &target_path)
            }),
        )
        .map_err(|e| format!("PrintToPdfStream: {e}"))?;
    }
    Ok(())
}

/// Copy the whole PDF stream into `path` via a Win32 file stream.
unsafe fn copy_stream_to_file(src: &IStream, path: &str) -> windows_core::Result<()> {
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();

    // CREATEFILE2_* option flags live in Win32::Storage::FileSystem, which we
    // deliberately do not pull in; SHCreateStreamOnFileEx's grfmode (STGM)
    // plus FILE_ATTRIBUTE_NORMAL (0x80) are all we need.
    let file_stream: IStream = windows::Win32::UI::Shell::SHCreateStreamOnFileEx(
        PCWSTR::from_raw(wide.as_ptr()),
        (STGM_CREATE | STGM_WRITE).0,
        0x80, // FILE_ATTRIBUTE_NORMAL
        true,
        None,
    )?;

    const CHUNK: usize = 256 * 1024;
    let mut buf = vec![0u8; CHUNK];
    loop {
        let mut read: u32 = 0;
        src.Read(buf.as_mut_ptr().cast(), CHUNK as u32, Some(&mut read))
            .ok()?;
        if read == 0 {
            break;
        }
        let mut written: u32 = 0;
        file_stream
            .Write(buf.as_ptr().cast(), read, Some(&mut written))
            .ok()?;
        if written != read {
            return Err(WinError::from_hresult(E_FAIL));
        }
    }
    Ok(())
}

/// Tauri command: the file dialog runs on the JS side (dialog plugin); this
/// receives the chosen absolute path and renders the CURRENT document —
/// the open print modal — into it.
///
/// Hardening note: the path arrives from the webview, but the dialog filter
/// is UX-only. The boundary enforced here is the extension gate
/// (`.pdf` only, no directories) — a compressed webview can no longer drop
/// another file type. The path itself cannot be confined: the operator picks
/// where PDFs land, and a Save As confined to one directory is a broken Save
/// As. That accepted risk is the same trust we place in the Save dialog.
///
/// ASYNC, deliberately. `webview.with_webview` schedules the WebView2 capture
/// onto the UI thread, and this function then waits for it. As a *synchronous*
/// command it ran on that same thread, so the UI thread was blocked inside
/// `recv_timeout` while the work it was waiting for could never be scheduled —
/// every save sat for the full `SAVE_TIMEOUT` and then failed with "Saving the
/// PDF timed out". Declaring it `async` moves the wait onto the async runtime,
/// leaving the UI thread free to run the capture, which is what the handler
/// needs in order to complete.
///
/// `margin_mm` and `paper` mirror the live print settings: the print CSS
/// writes them into `@page`, and the WebView2 print settings below apply the
/// same box, so Save PDF and Print agree with the in-app preview. Omit
/// `margin_mm` to keep WebView2's own default margin (surfaces with their own
/// `@page` geometry, such as job slips).
#[tauri::command]
pub async fn save_webview_as_pdf(
    webview: tauri::Webview<tauri::Wry>,
    path: String,
    margin_mm: Option<f64>,
    paper: Option<String>,
) -> Result<String, String> {
    let target = std::path::PathBuf::from(&path);
    if target.is_dir() {
        return Err("Refusing to overwrite a directory.".into());
    }
    // Same boundary as every export: never into the app's own trees.
    if crate::is_inside_app_dirs(webview.app_handle(), &target) {
        return Err(
            "Refusing to write inside the application's own data or install folder. Choose another destination."
                .into(),
        );
    }
    let name_ends_pdf = target
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.to_ascii_lowercase().ends_with(".pdf"))
        .unwrap_or(false);
    if !name_ends_pdf {
        return Err("File name must end with .pdf".into());
    }

    // Validate before scheduling any WebView2 work: a bad margin is a caller
    // bug, and failing here reports it instead of after a print attempt.
    let margin_in = margin_inches(margin_mm)?;
    let page_in = page_size_inches(paper.as_deref());
    render_current_document(&webview, path.clone(), page_in, margin_in).await?;
    Ok(path)
}

/// Render the CURRENT document into `pdf_path` with the given page box.
///
/// The WebView2 capture is scheduled onto the UI thread by `with_webview`;
/// this waits on a channel for its result. Shared by Save PDF and Print so
/// the two outputs cannot differ in page geometry.
async fn render_current_document(
    webview: &tauri::Webview<tauri::Wry>,
    pdf_path: String,
    page_in: (f64, f64),
    margin_in: Option<f64>,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<Result<(), String>>();

    webview
        .with_webview(move |platform| {
            let result = print_to_pdf_blocking(
                platform.controller(),
                platform.environment(),
                pdf_path,
                page_in,
                margin_in,
            );
            let _ = tx.send(result);
        })
        .map_err(|e| format!("cannot access webview: {e}"))?;

    match rx.recv_timeout(SAVE_TIMEOUT) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("Saving the PDF timed out".into()),
    }
}

/// Tauri command backing the Print button on statement surfaces: render the
/// document with the SAME paper size and margins Save PDF uses, then open the
/// PDF in the system viewer so its print dialog prints that exact page box.
///
/// Why not `window.print()`: the print dialog takes its paper from the
/// selected printer (often Letter), and CSS `@page` can only request a size -
/// so the printed sheet could disagree with the preview no matter what the
/// stylesheet says. A PDF carries its own page box, so what the operator
/// prints from it is what the preview drew.
#[tauri::command]
pub async fn print_webview_as_pdf(
    webview: tauri::Webview<tauri::Wry>,
    margin_mm: Option<f64>,
    paper: Option<String>,
) -> Result<String, String> {
    let margin_in = margin_inches(margin_mm)?;
    let page_in = page_size_inches(paper.as_deref());

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("dental-solutions-print-{stamp}.pdf"));
    let path_str = path.to_string_lossy().into_owned();

    render_current_document(&webview, path_str.clone(), page_in, margin_in).await?;

    webview
        .app_handle()
        .opener()
        .open_path(path_str.clone(), None::<&str>)
        .map_err(|e| format!("PDF saved to {path_str} but could not be opened: {e}"))?;
    Ok(path_str)
}

/// Print a PDF the frontend BUILT from the document's data (the Reports
/// approach). No WebView2 painting is involved, so a dark application theme can
/// never end up in the file: the bytes are a document the app wrote itself.
///
/// The bytes are checked for the PDF signature before they are written to a
/// temporary file, and that file lives in the system temp directory — a
/// compromised webview cannot use this command to drop an executable anywhere.
#[tauri::command]
pub fn print_generated_pdf(app: tauri::AppHandle, bytes_b64: String) -> Result<String, String> {
    let bytes = base64_decode(&bytes_b64)?;
    if bytes.len() < 5 || &bytes[..4] != b"%PDF" {
        return Err("The document is not a PDF.".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("dental-solutions-statement-{stamp}.pdf"));
    std::fs::write(&path, &bytes)
        .map_err(|e| format!("Could not write the print file: {e}"))?;
    let path_str = path.to_string_lossy().into_owned();
    app.opener()
        .open_path(path_str.clone(), None::<&str>)
        .map_err(|e| format!("PDF saved to {path_str} but could not be opened: {e}"))?;
    Ok(path_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_size_defaults_to_a4() {
        assert_eq!(page_size_inches(None), (A4_WIDTH_IN, A4_HEIGHT_IN));
        assert_eq!(page_size_inches(Some("a4")), (A4_WIDTH_IN, A4_HEIGHT_IN));
    }

    #[test]
    fn page_size_follows_the_letter_setting() {
        assert_eq!(
            page_size_inches(Some("letter")),
            (LETTER_WIDTH_IN, LETTER_HEIGHT_IN)
        );
    }

    #[test]
    fn margin_is_converted_from_millimetres_to_inches() {
        // 25.4 mm is exactly one inch; the three offered margins land where
        // the print CSS puts them.
        assert_eq!(margin_inches(Some(25.4)).unwrap(), Some(1.0));
        let normal = margin_inches(Some(12.0)).unwrap().unwrap();
        assert!((normal - 0.472_441).abs() < 1e-6);
        assert_eq!(margin_inches(None).unwrap(), None);
    }

    #[test]
    fn margin_rejects_values_the_print_settings_cannot_produce() {
        assert!(margin_inches(Some(-1.0)).is_err());
        assert!(margin_inches(Some(f64::NAN)).is_err());
        assert!(margin_inches(Some(MAX_MARGIN_MM + 1.0)).is_err());
        // The extremes are still accepted.
        assert!(margin_inches(Some(0.0)).is_ok());
        assert!(margin_inches(Some(MAX_MARGIN_MM)).is_ok());
    }
}


