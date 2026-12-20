//! Linux-PAM application interface. Load the system ABI on demand so the
//! unprivileged host and CLI can still stream on systems without PAM headers.
//! Only authentication and account policy are requested. Never open a login
//! session, set credentials, or answer a second challenge.
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;

use libloading::Library;
use zeroize::Zeroizing;

const PAM_SUCCESS: c_int = 0;
const PAM_CONV_ERR: c_int = 19;
const PAM_USER: c_int = 2;
const PAM_SILENT: c_int = 0x8000;
const PAM_DISALLOW_NULL_AUTHTOK: c_int = 1;
const PAM_PROMPT_ECHO_OFF: c_int = 1;
const PAM_ERROR_MSG: c_int = 3;
const PAM_TEXT_INFO: c_int = 4;
const UNAVAILABLE: &str = "unlock_auth_failed: Linux-PAM authentication is unavailable";

#[repr(C)]
struct Message {
    style: c_int,
    text: *const c_char,
}

#[repr(C)]
struct Reply {
    text: *mut c_char,
    code: c_int,
}

#[repr(C)]
struct Conversation {
    callback:
        unsafe extern "C" fn(c_int, *const *const Message, *mut *mut Reply, *mut c_void) -> c_int,
    data: *mut c_void,
}

struct Prompt {
    secret: Zeroizing<Vec<u8>>,
    answered: bool,
    rejected: bool,
}

// SAFETY: Linux-PAM owns the message pointers and response output slot for the
// call. The caller supplies one live Prompt for the whole pam_start/end pair.
// Validate the entire batch before allocating anything. PAM owns and frees a
// successful response using the C allocator.
unsafe extern "C" fn respond(
    count: c_int,
    messages: *const *const Message,
    replies: *mut *mut Reply,
    data: *mut c_void,
) -> c_int {
    if data.is_null() || replies.is_null() {
        return PAM_CONV_ERR;
    }
    let context = unsafe { &mut *data.cast::<Prompt>() };
    unsafe { *replies = ptr::null_mut() };
    if messages.is_null() || !(1..=32).contains(&count) || context.rejected {
        context.rejected = true;
        return PAM_CONV_ERR;
    }
    let mut index = None;
    for n in 0..count as usize {
        let message = unsafe { *messages.add(n) };
        if message.is_null() {
            context.rejected = true;
            return PAM_CONV_ERR;
        }
        match unsafe { (*message).style } {
            PAM_PROMPT_ECHO_OFF if !context.answered && index.is_none() => index = Some(n),
            PAM_ERROR_MSG | PAM_TEXT_INFO => {}
            _ => {
                context.rejected = true;
                return PAM_CONV_ERR;
            }
        }
    }
    let out = unsafe { libc::calloc(count as usize, std::mem::size_of::<Reply>()).cast::<Reply>() };
    if out.is_null() {
        context.rejected = true;
        return PAM_CONV_ERR;
    }
    if let Some(n) = index {
        let text = unsafe { libc::strdup(context.secret.as_ptr().cast()) };
        if text.is_null() {
            unsafe { libc::free(out.cast()) };
            context.rejected = true;
            return PAM_CONV_ERR;
        }
        unsafe { (*out.add(n)).text = text };
        context.answered = true;
    }
    unsafe { *replies = out };
    PAM_SUCCESS
}

type Start = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const Conversation,
    *mut *mut c_void,
) -> c_int;
type Authenticate = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type GetItem = unsafe extern "C" fn(*const c_void, c_int, *mut *const c_void) -> c_int;

fn library() -> Result<Library, String> {
    // SAFETY: the versioned Linux-PAM system library exposes the ABI declared
    // in security/pam_appl.h. No path or symbol comes from a remote caller.
    unsafe { Library::new("libpam.so.0") }.map_err(|_| UNAVAILABLE.into())
}

pub(super) fn available() -> bool {
    library().is_ok()
}

pub(super) fn verify(username: &str, password: &str) -> Result<(), String> {
    let user = CString::new(username).map_err(|_| "unlock_invalid_username")?;
    let mut prompt = Prompt {
        secret: Zeroizing::new(
            CString::new(password)
                .map_err(|_| "unlock_invalid_password")?
                .into_bytes_with_nul(),
        ),
        answered: false,
        rejected: false,
    };
    let conv = Conversation {
        callback: respond,
        data: ptr::from_mut(&mut prompt).cast(),
    };
    let service = if std::path::Path::new("/etc/pam.d/openbitfun-remote-desktop").is_file() {
        c"openbitfun-remote-desktop"
    } else {
        c"login"
    };
    let library = library()?;
    // SAFETY: resolve all symbols before starting the transaction. The library,
    // conversation and application data outlive pam_end. The PAM item is read
    // only while the transaction owns it.
    unsafe {
        let start = library
            .get::<Start>(b"pam_start")
            .map_err(|_| UNAVAILABLE)?;
        let authenticate = library
            .get::<Authenticate>(b"pam_authenticate")
            .map_err(|_| UNAVAILABLE)?;
        let check = library
            .get::<Authenticate>(b"pam_acct_mgmt")
            .map_err(|_| UNAVAILABLE)?;
        let item = library
            .get::<GetItem>(b"pam_get_item")
            .map_err(|_| UNAVAILABLE)?;
        let end = library
            .get::<Authenticate>(b"pam_end")
            .map_err(|_| UNAVAILABLE)?;
        let mut handle = ptr::null_mut();
        if start(service.as_ptr(), user.as_ptr(), &conv, &mut handle) != PAM_SUCCESS
            || handle.is_null()
        {
            return Err(UNAVAILABLE.into());
        }
        let flags = PAM_SILENT | PAM_DISALLOW_NULL_AUTHTOK;
        let auth = authenticate(handle, flags);
        let mut status = auth;
        if auth == PAM_SUCCESS && prompt.answered && !prompt.rejected {
            status = check(handle, flags);
        }
        let mut actual = ptr::null();
        let accepted = status == PAM_SUCCESS
            && prompt.answered
            && !prompt.rejected
            && item(handle, PAM_USER, &mut actual) == PAM_SUCCESS
            && !actual.is_null()
            && CStr::from_ptr(actual.cast()) == user.as_c_str();
        let ended = end(handle, status);
        if accepted && ended == PAM_SUCCESS {
            Ok(())
        } else if auth == 7 && prompt.answered && !prompt.rejected {
            Err("unlock_invalid_password: Linux-PAM rejected the password".into())
        } else {
            Err(
                "unlock_auth_failed: Linux-PAM could not verify this account non-interactively"
                    .into(),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_hidden_challenge_and_no_echo_or_mfa_replay() {
        for styles in [vec![1, 1], vec![2], vec![99], vec![3, 4, 1]] {
            let mut p = Prompt {
                secret: Zeroizing::new(b"fixture\0".to_vec()),
                answered: false,
                rejected: false,
            };
            let messages: Vec<_> = styles
                .iter()
                .map(|&style| Message {
                    style,
                    text: ptr::null(),
                })
                .collect();
            let pointers: Vec<_> = messages.iter().map(ptr::from_ref).collect();
            let mut replies = ptr::null_mut();
            let data = ptr::from_mut(&mut p).cast();
            let result =
                unsafe { respond(pointers.len() as i32, pointers.as_ptr(), &mut replies, data) };
            if styles == [3, 4, 1] {
                assert_eq!(result, PAM_SUCCESS);
                unsafe {
                    assert!((*replies).text.is_null());
                    let secret = (*replies.add(2)).text;
                    assert_eq!(CStr::from_ptr(secret), c"fixture");
                    libc::free(secret.cast());
                    libc::free(replies.cast());
                }
                assert_eq!(
                    unsafe { respond(3, pointers.as_ptr(), &mut replies, data) },
                    PAM_CONV_ERR
                );
            } else {
                assert_eq!(result, PAM_CONV_ERR);
            }
            assert!(replies.is_null());
            assert!(p.rejected);
        }
    }
}
