// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Drawing.Text;

namespace PwshCommander.Bridge;

/// <summary>
/// The installed font families for the Settings font pickers (the `fonts` op). GDI's list includes fonts
/// installed for the user only (%LOCALAPPDATA%\Microsoft\Windows\Fonts), unlike WPF's; the page's own
/// queryLocalFonts needs a user gesture and a permission, so it often gives nothing.
/// </summary>
public static class Fonts
{
    public static List<string> Families()
    {
        using var installed = new InstalledFontCollection();
        return installed.Families
            .Select(f => f.Name)
            // '@Name' are the vertical (CJK) variants GDI lists next to each family.
            .Where(n => n.Length > 0 && !n.StartsWith('@'))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Order(StringComparer.OrdinalIgnoreCase)
            .ToList();
    }
}
