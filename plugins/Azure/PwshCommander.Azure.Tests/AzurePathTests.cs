using Xunit;

namespace PwshCommander.Azure.Tests;

public class AzurePathTests
{
    [Fact]
    public void EmptyIsRoot() => Assert.Equal(AzureLevel.Root, AzurePath.Parse("").Level);

    [Fact]
    public void BlobPath()
    {
        var p = AzurePath.Parse(@"contoso.com\Sub A\acct\c1\dir\f.txt");
        Assert.Equal(AzureLevel.Blob, p.Level);
        Assert.Equal("dir/f.txt", p.BlobPath);
        Assert.Equal("dir/f.txt/", p.BlobPrefix);
        Assert.Equal(@"contoso.com\Sub A\acct\c1\dir\f.txt", p.ToProviderPath());
    }

    [Fact]
    public void SlashesAndSubscription()
    {
        Assert.Equal(AzureLevel.Subscription, AzurePath.Parse("contoso.com/Sub A").Level);
        Assert.Equal(AzureLevel.Tenant, AzurePath.Parse(@"\contoso.com\").Level);
    }

    [Fact]
    public void ParentAndChild()
    {
        var c = AzurePath.Parse(@"t\s\a\c");
        Assert.Equal(AzureLevel.Container, c.Level);
        Assert.Equal(AzureLevel.Account, c.Parent.Level);
        Assert.Equal(@"t\s\a\c\d", c.Child("d").ToProviderPath());
        Assert.Equal(@"t\s\a\c\d", c.Child("d").Child("e").Parent.ToProviderPath());
        Assert.Equal(AzureLevel.Root, AzurePath.Parse("t").Parent.Level);
    }

    [Fact]
    public void SubscriptionFolderNames()
    {
        var id = "1234abcd-0000-0000-0000-000000000000";
        Assert.Equal("Prod", AzureNames.SubscriptionFolder("Prod", id, false));
        Assert.Equal("Prod (1234abcd)", AzureNames.SubscriptionFolder("Prod", id, true));
        Assert.Equal("a/b (1234abcd)", AzureNames.SubscriptionFolder("a/b", id, false));
    }
}
