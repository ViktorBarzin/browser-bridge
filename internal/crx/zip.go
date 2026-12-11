package crx

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// zipEpoch is the timestamp every entry carries. Real modification times
// would make two packs of the same source produce different bytes, and a CRX
// that changes without its source changing is a CRX nobody can check.
var zipEpoch = time.Date(2020, time.January, 1, 0, 0, 0, 0, time.UTC)

// ZipDir packs a built extension directory into the zip archive that goes
// inside a CRX. Entries are sorted, timestamps are fixed and only regular
// files are included, so the same tree always gives the same bytes.
func ZipDir(dir string) ([]byte, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("the build directory could not be read: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is a file, and the packer needs the directory the build wrote", dir)
	}

	var names []string
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("%s is a symlink, and a CRX cannot carry one: build to a directory of real files", rel)
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%s is neither a file nor a directory, so it cannot be packed", rel)
		}
		names = append(names, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(names) == 0 {
		return nil, errors.New("the build directory holds no files: run the extension build first")
	}
	sort.Strings(names)

	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, name := range names {
		header := &zip.FileHeader{Name: name, Method: zip.Deflate, Modified: zipEpoch}
		header.SetMode(0o644)
		entry, err := w.CreateHeader(header)
		if err != nil {
			return nil, fmt.Errorf("%s could not be added to the archive: %w", name, err)
		}
		body, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			return nil, fmt.Errorf("%s could not be read: %w", name, err)
		}
		if _, err := entry.Write(body); err != nil {
			return nil, fmt.Errorf("%s could not be written to the archive: %w", name, err)
		}
	}
	if err := w.Close(); err != nil {
		return nil, fmt.Errorf("the archive could not be finished: %w", err)
	}
	return buf.Bytes(), nil
}
