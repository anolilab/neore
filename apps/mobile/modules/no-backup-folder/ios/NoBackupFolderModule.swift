import ExpoModulesCore

public final class NoBackupFolderModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NoBackupFolder")

    // The system empties Library/Caches and tmp, and nothing else. What lies in Application Support is backed up
    // unless its folder says otherwise. Said again on every call: file operations can reset the value.
    AsyncFunction("getPath") { () -> String in
      var folder = try FileManager.default
        .url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        .appendingPathComponent("no-backup", isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try folder.setResourceValues(values)

      return folder.path
    }
  }
}
