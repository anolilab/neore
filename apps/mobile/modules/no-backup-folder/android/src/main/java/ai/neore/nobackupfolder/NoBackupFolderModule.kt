package ai.neore.nobackupfolder

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class NoBackupFolderModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("NoBackupFolder")

    // Auto Backup never copies this folder, whatever the app's backup rules say, and "Clear cache" leaves it.
    AsyncFunction<String>("getPath") {
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      context.noBackupFilesDir.path
    }
  }
}
