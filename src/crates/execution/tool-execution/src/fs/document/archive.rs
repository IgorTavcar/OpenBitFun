//! Read-only archive directories. Entry names are display data, never filesystem paths.

use std::io::{Cursor, Read};

use flate2::read::MultiGzDecoder;
use serde::Serialize;
use zip::ZipArchive;

const MAX_ENTRIES: usize = 1000;
const MAX_NAME_BYTES: usize = 256 * 1024;
const MAX_TAR_SCAN_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct ArchiveListing {
    pub entries: Vec<String>,
    pub truncated: bool,
}

#[derive(Clone, Copy)]
pub enum ArchiveFormat {
    Zip,
    Tar,
    TarGzip,
}

impl ArchiveFormat {
    pub fn from_path(path: &str) -> Option<Self> {
        let (_, ext) = path.rsplit_once('.')?;
        match ext.to_ascii_lowercase().as_str() {
            "zip" | "jar" | "war" | "apk" | "aab" | "whl" | "vsix" | "cbz" => Some(Self::Zip),
            "tar" => Some(Self::Tar),
            "tgz" => Some(Self::TarGzip),
            "gz" if path.to_ascii_lowercase().ends_with(".tar.gz") => Some(Self::TarGzip),
            _ => None,
        }
    }

    pub async fn list(self, bytes: Vec<u8>) -> Result<ArchiveListing, String> {
        if bytes.len() > super::MAX_DOCUMENT_INPUT_BYTES {
            return Err("Archive exceeds the document preview limit".into());
        }
        let permit = super::document_conversion_semaphore()
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            self.list_bytes(&bytes)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    fn list_bytes(self, bytes: &[u8]) -> Result<ArchiveListing, String> {
        let mut listing = ArchiveListing::default();
        let mut remaining = MAX_NAME_BYTES;
        match self {
            Self::Zip => {
                let archive = ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
                for name in archive.file_names() {
                    if !listing.push(name, &mut remaining) {
                        break;
                    }
                }
            }
            Self::Tar => listing.read_tar(bytes, &mut remaining)?,
            Self::TarGzip => listing.read_tar(MultiGzDecoder::new(bytes), &mut remaining)?,
        }
        Ok(listing)
    }
}

impl ArchiveListing {
    fn push(&mut self, name: &str, remaining: &mut usize) -> bool {
        if self.entries.len() == MAX_ENTRIES || name.len() > *remaining {
            self.truncated = true;
            return false;
        }
        *remaining -= name.len();
        self.entries.push(name.to_owned());
        true
    }

    fn read_tar(&mut self, reader: impl Read, remaining: &mut usize) -> Result<(), String> {
        let mut archive = tar::Archive::new(reader.take(MAX_TAR_SCAN_BYTES));
        let result = (|| -> std::io::Result<()> {
            for entry in archive.entries()? {
                let entry = entry?;
                let path = entry.path_bytes();
                if !self.push(&String::from_utf8_lossy(&path), remaining) {
                    break;
                }
            }
            Ok(())
        })();
        let unread_budget = archive.into_inner().limit();
        if unread_budget == 0 {
            self.truncated = true;
        } else {
            result.map_err(|e| e.to_string())?;
            if unread_budget == MAX_TAR_SCAN_BYTES {
                return Err("Missing TAR header".into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn lists_zip_names_without_reading_or_extracting_members() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("docs/报告.txt", options).unwrap();
        zip.write_all(b"hello").unwrap();
        zip.start_file("../outside", options).unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        let listing = ArchiveFormat::from_path("project.WHL")
            .unwrap()
            .list_bytes(&bytes)
            .unwrap();
        assert_eq!(listing.entries, ["docs/报告.txt", "../outside"]);
        assert!(!listing.truncated);
        assert!(ArchiveFormat::Zip.list_bytes(b"not a zip").is_err());
    }

    #[test]
    fn lists_tar_and_compressed_tar_with_an_entry_limit() {
        let mut archive = tar::Builder::new(Vec::new());
        for i in 0..=MAX_ENTRIES {
            let mut header = tar::Header::new_gnu();
            header.set_size(0);
            archive
                .append_data(&mut header, format!("item-{i}"), &[][..])
                .unwrap();
        }
        let bytes = archive.into_inner().unwrap();
        let tar = ArchiveFormat::Tar.list_bytes(&bytes).unwrap();
        assert!(tar.truncated);
        assert_eq!(tar.entries.len(), MAX_ENTRIES);
        let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gzip.write_all(&bytes).unwrap();
        assert_eq!(
            ArchiveFormat::from_path("project.TAR.GZ")
                .unwrap()
                .list_bytes(&gzip.finish().unwrap())
                .unwrap(),
            tar
        );
        assert!(ArchiveFormat::from_path("plain.txt.gz").is_none());
        assert!(ArchiveFormat::TarGzip.list_bytes(b"corrupt").is_err());
        assert!(ArchiveFormat::Tar.list_bytes(b"").is_err());
        let empty = tar::Builder::new(Vec::new()).into_inner().unwrap();
        assert_eq!(
            ArchiveFormat::Tar.list_bytes(&empty).unwrap(),
            ArchiveListing::default()
        );
    }
}
