import Foundation

/// The client resolves known locations locally. Plans cannot supply file paths.
public enum StandardFolder: String, CaseIterable {
    case downloads, desktop, documents, pictures, movies, music, applications

    public var url: URL? {
        let directory: FileManager.SearchPathDirectory
        switch self {
        case .downloads: directory = .downloadsDirectory
        case .desktop: directory = .desktopDirectory
        case .documents: directory = .documentDirectory
        case .pictures: directory = .picturesDirectory
        case .movies: directory = .moviesDirectory
        case .music: directory = .musicDirectory
        case .applications: directory = .applicationDirectory
        }
        return FileManager.default.urls(for: directory, in: self == .applications ? .localDomainMask : .userDomainMask).first
    }
}
