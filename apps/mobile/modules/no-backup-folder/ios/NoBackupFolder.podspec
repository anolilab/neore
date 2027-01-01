Pod::Spec.new do |s|
  s.name           = 'NoBackupFolder'
  s.version        = '1.0.0'
  s.summary        = 'The folder of what only this phone holds: never purged by the system, and left out of backups'
  s.author         = 'Neore'
  s.homepage       = 'https://github.com/anolilab/neore'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
