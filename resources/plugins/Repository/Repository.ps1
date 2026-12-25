# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# The explain viewer (Ctrl+Shift+F3) on a code repository or project: its key commands, found by the bridge's
# Get-PcRepositoryCommand (plugin API 1.20) without running anything, shown with a Run button that asks first.

Register-PcDescriber repository -Kind Folder -Contains @(
    '.git'
    # .NET, C++
    '*.sln', '*.slnx', '*.csproj', '*.fsproj', '*.vbproj', '*.vcxproj', 'CMakeLists.txt', 'meson.build', 'Makefile'
    # Node.js, Deno, Python
    'package.json', 'deno.json', 'deno.jsonc', 'pyproject.toml', 'setup.py', 'requirements.txt', 'Pipfile', 'environment.yml'
    # Rust, Go
    'Cargo.toml', 'go.mod', 'go.work'
    # Java, Kotlin, Android
    'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'build.xml', '.classpath'
    # PHP, Ruby, Dart and Flutter
    'composer.json', 'Gemfile', 'pubspec.yaml'
    # Containers and infrastructure
    'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'
    '*.tf', '*.tofu', 'terragrunt.hcl', 'terragrunt.stack.hcl', 'root.hcl'
) -Facts {
    param($Path)
    Get-PcRepositoryCommand -LiteralPath $Path -AsFacts
} -InstructionsFile ([IO.Path]::Combine($PcPlugin.Dir, 'explain-repository.md'))
